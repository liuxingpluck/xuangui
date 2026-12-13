/**
 * 积木 AI 纯可执行代码行统计工具（`bun srcTools/Count_Pure_Code.ts`）：
 * 1. 严格剔除多行注释、单行注释与空行，仅统计真实可执行代码行（中文注释与视觉空行计为 0 行，鼓励充分注释）；
 * 2. 按活跃 S8 模块（`src` / `web` / `srcChecks` / `srcTools` / `apps/shell` / `scripts`）及全仓汇总，对比基线降幅；
 * 3. 核心导出：`countPureCodeLines`。
 * 上游调用方：工程精简度审计与发版验收脚本。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';

//==========================================================
//  1. 统计范围常量与纯代码行数解析器
//==========================================================

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
/** 纳入统计的源码文件扩展名集合。 */
const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.scss', '.css', '.rs']);
/** 递归遍历时跳过的构建产物、依赖与运行时数据目录。 */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', '.git', 'cache', 'jimubotsData', 'assets']);
/** 活跃 S8 模块的历史基线纯代码行数（用于核算精简比例）。 */
const BASELINE_ACTIVE_S8 = 129_777;
/** 全仓（含 `ztools`）的历史基线纯代码行数。 */
const BASELINE_FULL_REPO = 395_297;

/** 剥离块注释、行注释与空行，计算单份源码文本的纯可执行代码行数。 */
export function countPureCodeLines(source: string): number {
  const noBlock = source.replace(/\/\*[\s\S]*?\*\//gu, '');
  let count = 0;
  for (const rawLine of noBlock.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('//')) continue;
    count += 1;
  }
  return count;
}

//==========================================================
//  2. 目录递归统计与终端汇总打印入口
//==========================================================

/** 递归统计目标目录下的源码文件数、纯代码行数与中文注释行数。 */
function scanDir(relDir: string): {
  readonly files: number;       /** 扫描到的源码文件总数 */
  readonly pureLines: number;   /** 纯可执行代码总行数 */
  readonly zhCommentLines: number; /** 包含中文字符的注释行数 */
} {
  const absRoot = path.join(REPO_ROOT, relDir);
  if (!fs.existsSync(absRoot)) return { files: 0, pureLines: 0, zhCommentLines: 0 };

  let files = 0;
  let pureLines = 0;
  let zhCommentLines = 0;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
        continue;
      }
      if (!entry.isFile() || !CODE_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
      const text = fs.readFileSync(path.join(dir, entry.name), 'utf8');
      files += 1;
      pureLines += countPureCodeLines(text);
      for (const line of text.split(/\r?\n/u)) {
        const t = line.trim();
        if ((t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) && /[\u4e00-\u9fa5]/u.test(t)) {
          zhCommentLines += 1;
        }
      }
    }
  };
  walk(absRoot);
  return { files, pureLines, zhCommentLines };
}

/** 打印各模块纯代码行数汇总与相对基线的削减比例。 */
function main(): void {
  // 1. 逐目录统计活跃 S8 源码模块并打印明细表格
  const activeDirs = ['src', 'web', 'srcChecks', 'srcTools', 'apps/shell', 'scripts'];
  let activePure = 0;
  let activeFiles = 0;
  let activeZh = 0;

  console.log('目录             | 文件数 |  纯代码行 | 中文注释行');
  console.log('-----------------|--------|-----------|-----------');
  for (const dir of activeDirs) {
    const stat = scanDir(dir);
    activeFiles += stat.files;
    activePure += stat.pureLines;
    activeZh += stat.zhCommentLines;
    const colDir = dir.padEnd(16);
    const colF = String(stat.files).padStart(6);
    const colP = String(stat.pureLines).padStart(9);
    const colZ = String(stat.zhCommentLines).padStart(9);
    console.log(`${colDir} | ${colF} | ${colP} | ${colZ}`);
  }


  // 2. 叠加 ztools 统计全仓合计并输出相对基线的削减百分比
  const ztoolsStat = scanDir('ztools');
  const fullPure = activePure + ztoolsStat.pureLines;
  const activeCut = (((BASELINE_ACTIVE_S8 - activePure) / BASELINE_ACTIVE_S8) * 100).toFixed(1);
  const fullCut = (((BASELINE_FULL_REPO - fullPure) / BASELINE_FULL_REPO) * 100).toFixed(1);
  console.log('-----------------|--------|-----------|-----------');
  console.log(
    `活跃 S8 合计     | ${String(activeFiles).padStart(6)} | ${String(activePure).padStart(9)}`
      + ` | ${String(activeZh).padStart(9)}  (基线 ${BASELINE_ACTIVE_S8}, 降幅 ${activeCut}%)`,
  );
  console.log(
    `全仓合计(+ztools)| ${String(activeFiles + ztoolsStat.files).padStart(6)} | ${String(fullPure).padStart(9)}`
      + ` | ${String(activeZh + ztoolsStat.zhCommentLines).padStart(9)}  (基线 ${BASELINE_FULL_REPO}, 降幅 ${fullCut}%)`,
  );
}

if (import.meta.main) main();
