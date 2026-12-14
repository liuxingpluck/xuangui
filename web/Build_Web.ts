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


// ======================================= 路径常量与编译期转译器实例 =======================================

const WEB_ROOT = path.resolve(import.meta.dirname);
const MOBILE_ROOT = path.join(WEB_ROOT, 'mobile');
const REPO_ROOT = path.resolve(WEB_ROOT, '..');
const OUT_DIR = path.join(REPO_ROOT, 'dist', 'web');
const MOBILE_OUT_DIR = path.join(REPO_ROOT, 'dist', 'web-mobile');
const tsTranspiler = new Bun.Transpiler();
const QUOTED_LITERAL_RE = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/gu;


// ======================================= AntD / Icons 命名空间子路径树摇重写引擎 =======================================

function loadSubpathExports(entryFilePath: string, targetPrefix: string): Map<string, string> {
  const exportMap = new Map<string, string>();
  if (!fs.existsSync(entryFilePath)) return exportMap;
  const src = fs.readFileSync(entryFilePath, 'utf8');
  for (const m of src.matchAll(/export\s+\{\s*default\s+as\s+(\w+)\s*\}\s+from\s+['"]\.\/([^'"]+)['"]/gu)) {
    if (m[1] && m[2]) exportMap.set(m[1], `${targetPrefix}${m[2]}`);
  }
  return exportMap;
}

function getRuntimeCodeText(filePath: string, sourceWithoutImport: string): string {
  const loader: 'ts' | 'tsx' = filePath.endsWith('.tsx') ? 'tsx' : 'ts';
  return tsTranspiler.transformSync(sourceWithoutImport, loader)
    .replace(QUOTED_LITERAL_RE, (lit) => ' '.repeat(lit.length));
}

function rewriteNamespaceToSubpaths(input: {
  readonly filePath: string; readonly sourceText: string; readonly packageName: string;
  readonly subpathMap: ReadonlyMap<string, string>; readonly aliasPrefix: string;
}): string {
  const escapedPkg = input.packageName.replaceAll('/', '\\/');
  const nsImportRe = new RegExp(`^import\\s+\\*\\s+as\\s+(\\w+)\\s+from\\s+['"]${escapedPkg}['"]\\s*;?`, 'mu');
  const nsAlias = nsImportRe.exec(input.sourceText)?.[1];
  if (!nsAlias) return input.sourceText;

  const runtimeCode = getRuntimeCodeText(input.filePath, input.sourceText.replace(nsImportRe, ''));
  if (new RegExp(`(?<![.\\w$])${nsAlias}(?!\\s*\\.)\\b`, 'u').test(runtimeCode)) return input.sourceText;

  const used = new Set<string>();
  for (const hit of runtimeCode.matchAll(new RegExp(`(?<![.\\w$])${nsAlias}\\.(\\w+)\\b`, 'gu'))) {
    if (hit[1] && input.subpathMap.has(hit[1])) used.add(hit[1]);
  }
  const imports = [`import type * as ${nsAlias} from '${input.packageName}';`];
  for (const m of used) imports.push(`import ${input.aliasPrefix}${m} from '${input.subpathMap.get(m)!}';`);

  let body = input.sourceText.replace(nsImportRe, imports.join('\n'));
  for (const m of used) {
    body = body.replace(new RegExp(`(?<![.\\w$])${nsAlias}\\.${m}\\b`, 'gu'), `${input.aliasPrefix}${m}`);
  }
  return body;
}


// ======================================= Bun 编译插件：Sass 样式编译与子路径树摇拦截 =======================================

function createSassPlugin(): BunPlugin {
  return {
    name: 'jimubots-sass-compiler',
    setup(build): void {
      build.onLoad({ filter: /\.scss$/u }, (args) => ({
        contents: sass.compile(args.path, { style: 'compressed' }).css, loader: 'css',
      }));
    },
  };
}

function createAntdSubpathPlugin(repoRoot: string): BunPlugin {
  const antdMap = loadSubpathExports(path.join(repoRoot, 'node_modules', 'antd', 'es', 'index.js'), 'antd/es/');
  const iconsMap = loadSubpathExports(
    path.join(repoRoot, 'node_modules', '@ant-design', 'icons', 'es', 'icons', 'index.js'),
    '@ant-design/icons/es/icons/',
  );
  return {
    name: 'jimubots-antd-subpath',
    setup(build): void {
      build.onLoad({ filter: /[\\/]web[\\/].+\.(?:ts|tsx)$/u }, (args) => {
        if (args.path.endsWith('Build_Web.ts')) return undefined;
        const raw = fs.readFileSync(args.path, 'utf8');
        const loader: 'ts' | 'tsx' = args.path.endsWith('.tsx') ? 'tsx' : 'ts';
        if (!raw.includes('antd') && !raw.includes('@ant-design/icons')) return { contents: raw, loader };
        let updated = rewriteNamespaceToSubpaths({
          filePath: args.path, sourceText: raw, packageName: 'antd', subpathMap: antdMap, aliasPrefix: '__antd_',
        });
        updated = rewriteNamespaceToSubpaths({
          filePath: args.path, sourceText: updated, packageName: '@ant-design/icons',
          subpathMap: iconsMap, aliasPrefix: '__icon_',
        });
        return { contents: updated, loader };
      });
    },
  };
}


// ======================================= 产物路径规范化与双端打包执行器 =======================================

function replaceInFile(filePath: string, replacements: readonly [string, string][]): void {
  const raw = fs.readFileSync(filePath, 'utf8');
  let next = raw;
  for (const [from, to] of replacements) next = next.replaceAll(from, to);
  if (next !== raw) fs.writeFileSync(filePath, next, 'utf8');
}

function normalizeChunkAssetImports(outDir: string): void {
  const assetsDir = path.join(outDir, 'assets');
  if (!fs.existsSync(assetsDir)) return;
  const rules: readonly [string, string][] = [
    ['"/assets/', '"./'], ["'/assets/", "'./"], ['"./assets/', '"./'], ["'./assets/", "'./"],
  ];
  for (const entry of fs.readdirSync(assetsDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.js')) replaceInFile(path.join(assetsDir, entry.name), rules);
  }
}

async function buildWebTarget(input: {
  readonly label: string; readonly entryHtml: string; readonly rootDir: string;
  readonly outDir: string; readonly copySkill?: boolean;
}): Promise<{ readonly outDir: string; readonly fileCount: number }> {
  const targetOutDir = path.resolve(input.outDir);
  fs.rmSync(targetOutDir, { recursive: true, force: true });
  const buildResult = await Bun.build({
    entrypoints: [input.entryHtml], outdir: targetOutDir, root: input.rootDir,
    target: 'browser', splitting: true, minify: true,
    plugins: [createSassPlugin(), createAntdSubpathPlugin(REPO_ROOT)],
    naming: { entry: '[dir]/[name].[ext]', chunk: 'assets/[name]-[hash].[ext]', asset: 'assets/[name]-[hash].[ext]' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  if (!buildResult.success) {
    for (const logItem of buildResult.logs) console.error(logItem);
    throw new Error(`web/Build_Web.ts：${input.label} 构建失败`);
  }

  const indexHtmlPath = path.join(targetOutDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) throw new Error(`web/Build_Web.ts：${input.label} 缺少 index.html 产物`);
  for (const entry of fs.readdirSync(targetOutDir, { withFileTypes: true })) {
    if (!entry.isFile() || (!entry.name.endsWith('.js') && !entry.name.endsWith('.css'))) continue;
    const assetsDir = path.join(targetOutDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.renameSync(path.join(targetOutDir, entry.name), path.join(assetsDir, entry.name));
    replaceInFile(indexHtmlPath, [
      [`"./${entry.name}"`, `"./assets/${entry.name}"`],
      [`"/${entry.name}"`, `"./assets/${entry.name}"`],
      [`"${entry.name}"`, `"./assets/${entry.name}"`],
    ]);
  }

  replaceInFile(indexHtmlPath, [
    ['href="/assets/', 'href="./assets/'], ['src="/assets/', 'src="./assets/'],
    ['href="assets/', 'href="./assets/'], ['src="assets/', 'src="./assets/'],
  ]);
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
    const skillSrc = path.join(WEB_ROOT, 'public', 'SKILL.md');
    if (fs.existsSync(skillSrc)) {
      fs.copyFileSync(skillSrc, path.join(targetOutDir, 'SKILL.md'));
      extraCount += 1;
    }
  }
  for (const out of buildResult.outputs) {
    console.log(`[${input.label}] ${path.relative(REPO_ROOT, out.path)}  ${(out.size / 1024).toFixed(1)} KiB`);
  }
  return { outDir: targetOutDir, fileCount: buildResult.outputs.length + extraCount };
}


// ======================================= 对外构建入口函数与 CLI 直跑逻辑 =======================================

/** 执行桌面端前端构建并输出静态资源至仓库 dist/web/ 目录。 */
export async function buildChatWeb(options?: {
  readonly outDir?: string;
}): Promise<{ readonly outDir: string; readonly fileCount: number }> {
  return buildWebTarget({
    label: 'web', entryHtml: path.join(WEB_ROOT, 'index.html'), rootDir: WEB_ROOT,
    outDir: options?.outDir?.trim() ? options.outDir : OUT_DIR, copySkill: true,
  });
}

/** 执行移动端前端构建并输出静态资源至仓库 dist/web-mobile/ 目录。 */
export async function buildMobileWeb(options?: {
  readonly outDir?: string;
}): Promise<{ readonly outDir: string; readonly fileCount: number }> {
  return buildWebTarget({
    label: 'web-mobile', entryHtml: path.join(MOBILE_ROOT, 'index.html'), rootDir: MOBILE_ROOT,
    outDir: options?.outDir?.trim() ? options.outDir : MOBILE_OUT_DIR,
  });
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const onlyIdx = process.argv.indexOf('--only');
  const onlyTarget = onlyIdx >= 0 ? process.argv[onlyIdx + 1] : undefined;
  if (onlyTarget === 'web') await buildChatWeb();
  else if (onlyTarget === 'mobile') await buildMobileWeb();
  else { await buildChatWeb(); await buildMobileWeb(); }
}
