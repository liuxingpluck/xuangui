/**
 * 积木 AI 统一前端构建脚本（桌面端 + 移动端双入口，原生 Bun.build + Sass + 代码分割 + AntD/Icons 子路径树摇）。
 * 1. 构建产物：桌面端 `web/index.html` → `dist/web/`（附带 SKILL.md）；移动端 `web/mobile/index.html` → `dist/web-mobile/`。
 * 2. 关键优化：编译期将 `antd` 与 `@ant-design/icons` 命名空间导入改写为子路径默认导入以实现精准树摇。
 * 3. 调用方式：支持 CLI 参数 `--only web` / `--only mobile` 单目标构建；同时导出 `buildChatWeb` / `buildMobileWeb` 供脚本调用。
 */
import type { BunPlugin } from 'bun';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sass from 'sass';

//==========================================================
// 路径常量与编译期转译器实例
//==========================================================

/** 前端源码根目录。 */
const WEB_ROOT = path.resolve(import.meta.dirname);

/** 移动端源码入口目录。 */
const MOBILE_ROOT = path.join(WEB_ROOT, 'mobile');

/** 仓库根目录。 */
const REPO_ROOT = path.resolve(WEB_ROOT, '..');

/** 默认桌面端静态产物输出目录（仅写入仓内 dist/web/）。 */
const OUT_DIR = path.join(REPO_ROOT, 'dist', 'web');

/** 默认移动端静态产物输出目录（仅写入仓内 dist/web-mobile/）。 */
const MOBILE_OUT_DIR = path.join(REPO_ROOT, 'dist', 'web-mobile');

/** 纯运行时代码分析用的 Bun 转译器。 */
const tsTranspiler = new Bun.Transpiler();

/** 字符串字面量剥离正则。 */
const QUOTED_LITERAL_RE = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/gu;

//==========================================================
// AntD / Icons 命名空间子路径树摇重写引擎
//==========================================================

/**
 * 从 node_modules 中读取包的默认导出子路径映射表。
 * @param input 入口绝对路径与子路径前缀。
 * @returns 导出名到子路径模块的映射字典。
 */
function loadSubpathExports(input: {
  readonly entryFilePath: string;
  readonly targetPrefix: string;
}): Map<string, string> {
  const exportMap = new Map<string, string>();
  if (!fs.existsSync(input.entryFilePath)) return exportMap;

  const entrySource = fs.readFileSync(input.entryFilePath, 'utf8');
  const exportPattern = /export\s+\{\s*default\s+as\s+(\w+)\s*\}\s+from\s+['"]\.\/([^'"]+)['"]/gu;
  for (const matched of entrySource.matchAll(exportPattern)) {
    const symbolName = matched[1];
    const subpathName = matched[2];
    if (symbolName !== undefined && subpathName !== undefined) {
      exportMap.set(symbolName, `${input.targetPrefix}${subpathName}`);
    }
  }
  return exportMap;
}

/**
 * 提取剥离注释、类型注解与字面量后的纯运行时文本，防止误改非代码文本。
 * @param input 源文件路径与剥离 import 后的代码文本。
 * @returns 纯运行时分析字符串。
 */
function getRuntimeCodeText(input: {
  readonly filePath: string;
  readonly sourceWithoutImport: string;
}): string {
  let loaderKind: 'ts' | 'tsx' = 'ts';
  if (input.filePath.endsWith('.tsx')) {
    loaderKind = 'tsx';
  }
  const transformed = tsTranspiler.transformSync(input.sourceWithoutImport, loaderKind);
  return transformed.replace(QUOTED_LITERAL_RE, (literal) => ' '.repeat(literal.length));
}

/**
 * 将命名空间导入改写为按需子路径默认导入以减小打包体积。
 * @param input 文件路径、源码、目标包名、子路径映射表与本地别名前缀。
 * @returns 改写后的源码字符串。
 */
function rewriteNamespaceToSubpaths(input: {
  readonly filePath: string;
  readonly sourceText: string;
  readonly packageName: string;
  readonly subpathMap: ReadonlyMap<string, string>;
  readonly aliasPrefix: string;
}): string {
  // 1. 匹配目标包的命名空间导入语句并提取别名
  const escapedPkg = input.packageName.replaceAll('/', '\\/');
  const nsImportRe = new RegExp(`^import\\s+\\*\\s+as\\s+(\\w+)\\s+from\\s+['"]${escapedPkg}['"]\\s*;?`, 'mu');
  const nsMatch = nsImportRe.exec(input.sourceText);
  if (nsMatch === null) return input.sourceText;
  const nsAlias = nsMatch[1];
  if (nsAlias === undefined) return input.sourceText;


  // 2. 转译运行时代码并检查是否存在裸引用（若整包透传则放弃改写）
  const withoutImport = input.sourceText.replace(nsImportRe, '');
  const runtimeCode = getRuntimeCodeText({ filePath: input.filePath, sourceWithoutImport: withoutImport });
  const bareUseRe = new RegExp(`(?<![.\\w$])${nsAlias}(?!\\s*\\.)\\b`, 'u');
  if (bareUseRe.test(runtimeCode)) return input.sourceText;


  // 3. 收集实际访问的子路径成员并生成按需默认导入声明
  const memberAccessRe = new RegExp(`(?<![.\\w$])${nsAlias}\\.(\\w+)\\b`, 'gu');
  const usedMembers = new Set<string>();
  for (const hit of runtimeCode.matchAll(memberAccessRe)) {
    const memberName = hit[1];
    if (memberName !== undefined && input.subpathMap.has(memberName)) {
      usedMembers.add(memberName);
    }
  }
  const rewrittenLines = [`import type * as ${nsAlias} from '${input.packageName}';`];
  for (const memberName of usedMembers) {
    const targetSubpath = input.subpathMap.get(memberName);
    if (targetSubpath !== undefined) {
      rewrittenLines.push(`import ${input.aliasPrefix}${memberName} from '${targetSubpath}';`);
    }
  }


  // 4. 替换原 import 行与全文成员访问表达式
  let rewrittenBody = input.sourceText.replace(nsImportRe, rewrittenLines.join('\n'));
  for (const memberName of usedMembers) {
    const memberReplaceRe = new RegExp(`(?<![.\\w$])${nsAlias}\\.${memberName}\\b`, 'gu');
    rewrittenBody = rewrittenBody.replace(memberReplaceRe, `${input.aliasPrefix}${memberName}`);
  }
  return rewrittenBody;
}

//==========================================================
// Bun 编译插件：Sass 样式编译与子路径树摇拦截
//==========================================================

/**
 * 构造 Sass 编译插件（将 .scss 编译为标准压缩 CSS，零 Tailwind 与原子化类）。
 * @returns BunPlugin 实例。
 */
function createSassPlugin(): BunPlugin {
  return {
    name: 'jimubots-sass-compiler',
    /** 注册 .scss 文件拦截编译钩子。 */
    setup(build): void {
      build.onLoad({ filter: /\.scss$/u }, (args) => {
        const compiled = sass.compile(args.path, { style: 'compressed' });
        return {
          contents: compiled.css,
          loader: 'css',
        };
      });
    },
  };
}

/**
 * 构造 Ant Design 6 与图标库按需子路径重写插件。
 * @param input 仓库根目录路径。
 * @returns BunPlugin 实例。
 */
function createAntdSubpathPlugin(input: { readonly repoRoot: string }): BunPlugin {
  const antdEntry = path.join(input.repoRoot, 'node_modules', 'antd', 'es', 'index.js');
  const iconsEntry = path.join(input.repoRoot, 'node_modules', '@ant-design', 'icons', 'es', 'icons', 'index.js');
  const antdMap = loadSubpathExports({ entryFilePath: antdEntry, targetPrefix: 'antd/es/' });
  const iconsMap = loadSubpathExports({
    entryFilePath: iconsEntry,
    targetPrefix: '@ant-design/icons/es/icons/',
  });

  return {
    name: 'jimubots-antd-subpath',
    /** 拦截 web/ 下 TS/TSX 源码重写命名空间导入。 */
    setup(build): void {
      build.onLoad({ filter: /[\\/]web[\\/].+\.(?:ts|tsx)$/u }, (args) => {
        if (args.path.endsWith('Build_Web.ts')) return undefined;

        const rawSource = fs.readFileSync(args.path, 'utf8');
        let loaderKind: 'ts' | 'tsx' = 'ts';
        if (args.path.endsWith('.tsx')) {
          loaderKind = 'tsx';
        }
        if (!rawSource.includes('antd') && !rawSource.includes('@ant-design/icons')) {
          return { contents: rawSource, loader: loaderKind };
        }

        let updated = rewriteNamespaceToSubpaths({
          filePath: args.path,
          sourceText: rawSource,
          packageName: 'antd',
          subpathMap: antdMap,
          aliasPrefix: '__antd_',
        });
        updated = rewriteNamespaceToSubpaths({
          filePath: args.path,
          sourceText: updated,
          packageName: '@ant-design/icons',
          subpathMap: iconsMap,
          aliasPrefix: '__icon_',
        });
        return { contents: updated, loader: loaderKind };
      });
    },
  };
}

//==========================================================
// 产物路径规范化与双端打包执行器
//==========================================================

/**
 * 规范化输出 index.html 中的静态资源引用为 `./assets/...`（兼容 `/m/` 与子路径托管）。
 * @param indexHtmlPath 打包生成的 index.html 磁盘绝对路径。
 */
function normalizeHtmlAssetPaths(indexHtmlPath: string): void {
  const rawHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  const normalized = rawHtml
    .replaceAll('href="/assets/', 'href="./assets/')
    .replaceAll('src="/assets/', 'src="./assets/')
    .replaceAll('href="assets/', 'href="./assets/')
    .replaceAll('src="assets/', 'src="./assets/');
  if (normalized !== rawHtml) {
    fs.writeFileSync(indexHtmlPath, normalized, 'utf8');
  }
}

/**
 * 规范化 assets/ 内 JS chunk 之间的绝对 `/assets/` 动态导入为相对 `./`，避免 `/m/` 下误跳至桌面端资产。
 * @param outDir 目标产物根目录。
 */
function normalizeChunkAssetImports(outDir: string): void {
  const assetsDir = path.join(outDir, 'assets');
  if (!fs.existsSync(assetsDir)) return;

  for (const entry of fs.readdirSync(assetsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    const filePath = path.join(assetsDir, entry.name);
    const raw = fs.readFileSync(filePath, 'utf8');
    const fixed = raw
      .replaceAll('"/assets/', '"./')
      .replaceAll("'/assets/", "'./")
      .replaceAll('"./assets/', '"./')
      .replaceAll("'./assets/", "'./");
    if (fixed !== raw) {
      fs.writeFileSync(filePath, fixed, 'utf8');
    }
  }
}

/**
 * 执行单目标前端打包（桌面端或移动端通用内核）。
 * @param input 入口 HTML、根目录、输出目录、可选 SKILL 复制开关与标签。
 * @returns 输出目录与产物总数。
 */
async function buildWebTarget(input: {
  readonly label: string;
  readonly entryHtml: string;
  readonly rootDir: string;
  readonly outDir: string;
  readonly copySkill?: boolean;
}): Promise<{ readonly outDir: string; readonly fileCount: number }> {
  // 1. 清空目标产物目录并执行 Bun.build 打包与代码分割
  const targetOutDir = path.resolve(input.outDir);
  fs.rmSync(targetOutDir, { recursive: true, force: true });
  const buildResult = await Bun.build({
    entrypoints: [input.entryHtml],
    outdir: targetOutDir,
    root: input.rootDir,
    target: 'browser',
    splitting: true,
    minify: true,
    plugins: [createSassPlugin(), createAntdSubpathPlugin({ repoRoot: REPO_ROOT })],
    naming: {
      entry: '[dir]/[name].[ext]',
      chunk: 'assets/[name]-[hash].[ext]',
      asset: 'assets/[name]-[hash].[ext]',
    },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  if (!buildResult.success) {
    for (const logItem of buildResult.logs) {
      console.error(logItem);
    }
    throw new Error(`web/Build_Web.ts：${input.label} 构建失败`);
  }


  // 2. 校验 index.html 并将散落在根目录的 JS/CSS 归位到 assets/ 子目录
  const indexHtmlPath = path.join(targetOutDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error(`web/Build_Web.ts：${input.label} 缺少 index.html 产物`);
  }
  for (const entry of fs.readdirSync(targetOutDir, { withFileTypes: true })) {
    const isRootAsset = entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.css'));
    if (!isRootAsset) continue;
    const assetsDir = path.join(targetOutDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.renameSync(path.join(targetOutDir, entry.name), path.join(assetsDir, entry.name));
    const htmlText = fs.readFileSync(indexHtmlPath, 'utf8');
    const nextHtml = htmlText
      .replaceAll(`"./${entry.name}"`, `"./assets/${entry.name}"`)
      .replaceAll(`"/${entry.name}"`, `"./assets/${entry.name}"`)
      .replaceAll(`"${entry.name}"`, `"./assets/${entry.name}"`);
    if (nextHtml !== htmlText) {
      fs.writeFileSync(indexHtmlPath, nextHtml, 'utf8');
    }
  }


  // 3. 规范化 HTML 与 Chunk 相对路径，复制公共头像目录与按需 SKILL.md 并打印产物清单
  normalizeHtmlAssetPaths(indexHtmlPath);
  normalizeChunkAssetImports(targetOutDir);
  let extraCount = 0;
  const avatarsSrcDir = path.join(WEB_ROOT, 'public', 'avatars');
  if (fs.existsSync(avatarsSrcDir)) {
    const avatarsOutDir = path.join(targetOutDir, 'avatars');
    fs.mkdirSync(avatarsOutDir, { recursive: true });
    for (const entry of fs.readdirSync(avatarsSrcDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      fs.copyFileSync(path.join(avatarsSrcDir, entry.name), path.join(avatarsOutDir, entry.name));
      extraCount += 1;
    }
  }
  if (input.copySkill === true) {
    const skillSrcPath = path.join(WEB_ROOT, 'public', 'SKILL.md');
    if (fs.existsSync(skillSrcPath)) {
      fs.copyFileSync(skillSrcPath, path.join(targetOutDir, 'SKILL.md'));
      extraCount += 1;
    }
  }
  for (const outputArtifact of buildResult.outputs) {
    const relOutput = path.relative(REPO_ROOT, outputArtifact.path);
    const sizeKb = (outputArtifact.size / 1024).toFixed(1);
    console.log(`[${input.label}] ${relOutput}  ${sizeKb} KiB`);
  }
  return {
    outDir: targetOutDir,
    fileCount: buildResult.outputs.length + extraCount,
  };
}

//==========================================================
// 对外构建入口函数与 CLI 直跑逻辑
//==========================================================

/**
 * 执行桌面端前端构建并输出静态资源至仓库 dist/web/ 目录。
 * @param options 可选自定义输出目录配置。
 * @returns 输出目录与产物总数。
 */
export async function buildChatWeb(options?: {
  readonly outDir?: string;
}): Promise<{ readonly outDir: string; readonly fileCount: number }> {
  const targetOutDir = options?.outDir?.trim() ? options.outDir : OUT_DIR;
  return buildWebTarget({
    label: 'web',
    entryHtml: path.join(WEB_ROOT, 'index.html'),
    rootDir: WEB_ROOT,
    outDir: targetOutDir,
    copySkill: true,
  });
}

/**
 * 执行移动端前端构建并输出静态资源至仓库 dist/web-mobile/ 目录。
 * @param options 可选自定义输出目录配置。
 * @returns 输出目录与产物总数。
 */
export async function buildMobileWeb(options?: {
  readonly outDir?: string;
}): Promise<{ readonly outDir: string; readonly fileCount: number }> {
  const targetOutDir = options?.outDir?.trim() ? options.outDir : MOBILE_OUT_DIR;
  return buildWebTarget({
    label: 'web-mobile',
    entryHtml: path.join(MOBILE_ROOT, 'index.html'),
    rootDir: MOBILE_ROOT,
    outDir: targetOutDir,
  });
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const onlyIdx = process.argv.indexOf('--only');
  const onlyTarget = onlyIdx >= 0 ? process.argv[onlyIdx + 1] : undefined;
  if (onlyTarget === 'web') {
    await buildChatWeb();
  } else if (onlyTarget === 'mobile') {
    await buildMobileWeb();
  } else {
    await buildChatWeb();
    await buildMobileWeb();
  }
}
