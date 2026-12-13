/** bun run count 按目录统计源码。纯代码行排除空行、整行注释和块注释，包含类型声明。 */
import * as fs from 'node:fs';
import * as path from 'node:path';


// ======================================= 统计范围 =======================================
const REPO_ROOT = path.resolve(import.meta.dir, '..');
/** 纳入统计的源码文件扩展名集合。 */
const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.scss', '.css', '.rs']);
/** 递归遍历时跳过的构建产物、依赖与运行时数据目录。 */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', '.git', 'cache', 'jimubotsData', 'assets']);


/** 按文本估算，未解析字符串中的注释标记。 */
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


// ======================================= 按目录汇总 =======================================
/** 递归统计目标目录下的源码文件数、纯代码行数与中文注释行数。 */
function scanDir(relDir: string): {
  readonly files: number;       /** 扫描到的源码文件总数 */
  readonly pureLines: number;   /** 纯代码总行数 */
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


if (import.meta.main) {
  const rows = ['src', 'web', 'apps/shell', 'scripts', 'ztools'].map((dir) => {
    const { files, pureLines, zhCommentLines } = scanDir(dir);
    return { 目录: dir, 文件数: files, 纯代码行: pureLines, 中文注释行: zhCommentLines };
  });
  const total = { 目录: '合计', 文件数: 0, 纯代码行: 0, 中文注释行: 0 };
  for (const row of rows) {
    total.文件数 += row.文件数;
    total.纯代码行 += row.纯代码行;
    total.中文注释行 += row.中文注释行;
  }
  console.table([...rows, total]);
}
