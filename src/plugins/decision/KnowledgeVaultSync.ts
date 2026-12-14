/** 层次化知识库查询与原生 Obsidian Markdown 文件夹双向镜像同步模块。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'yaml';
import type { Bus } from '../../Bus.ts';
import type {
  KnowledgeBatchImportInput, KnowledgeBatchImportItem, KnowledgeBatchImportResult,
  KnowledgeDocDetail, KnowledgeListQuery, KnowledgeListResult, KnowledgeSyncVaultResult,
  ThinkingNodeRecord, UpsertKnowledgeDocInput,
} from '../../types/Types.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as thinkingGraphStore from './ThinkingGraphStore.ts';


// ======================================= 一、知识库路径、凭据脱敏正则与落盘规划类型 =======================================

const DEFAULT_KB_BOT_ID = 'xiaohe';
const VAULT_REL_DIR = 'knowledge/';
const VAULT_NODE_FILE_RE = /__([A-Za-z0-9_-]{4,12})\.md$/u;
const CLI_SECRET_RE = /\bcli_[A-Za-z0-9]{8,}\b/gu;
const HYPHEN_SECRET_KV_RE = new RegExp(
  '(["\']?(?:app[-_]?secret|api[-_]?key|access[-_]?token|private[-_]?key)["\']?\\s*[:=]\\s*)'
  + '(?:"[^"\\r\\n]*"|\'[^\'\\r\\n]*\'|[^\\s,;}\\]\\r\\n]+)',
  'giu',
);
const MAX_IMPORT_DEPTH = 32;

/** 单节点镜像落盘规划项。 */
interface VaultPlanEntry {
  readonly node: ThinkingNodeRecord;    /** 思考与知识库节点记录 */
  readonly absPath: string;             /** 目标 Markdown 绝对路径 */
  readonly markdown: string;            /** 生成的 Markdown 全文 */
}


// ======================================= 二、凭据脱敏、路径清洗与磁盘文件扫描辅助 =======================================

/** 统一擦除文本中的 API 密钥、Bearer 令牌、`app_secret`、`api_key` 与 `cli_*` 敏感凭据。 */
export function redactSecrets(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  return recordUtils.scrubSecretText({ text }).replace(HYPHEN_SECRET_KV_RE, '$1***').replace(CLI_SECRET_RE, 'cli_***');
}

/** 将标题或机器人标识清洗为跨平台安全的文件夹或文件名段（<= 60 字符）。 */
function sanitizeVaultSlug(raw: string, fallback: string): string {
  let stripped = '';
  for (let i = 0; i < raw.length; i += 1) stripped += raw.charCodeAt(i) < 32 ? '-' : (raw[i] ?? '');
  const clean = stripped
    .replace(/[<>:"/\\|?*]/gu, '-').replace(/\.{2,}/gu, '.').replace(/\s+/gu, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/gu, '').slice(0, 60).trim();
  if (clean.length === 0 || clean === '.' || clean === '..') return fallback;
  return pathGuard.RESERVED_DEVICE_RE.test(clean) ? `${clean}_doc` : clean;
}

/** 归一化路径比较键（Windows 下转为小写以便精确比对新旧文件路径）。 */
function toPathCompareKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 获取或创建原生知识库根目录。 */
function getKnowledgeRoot(bus: Bus, reason: string): string {
  return bus.CallFn({ from: 'decision', plugin: 'resources', fn: 'getRuntimeDir', args: ['knowledge'], reason });
}

/** 按节点数据生成带 YAML Frontmatter 的 Obsidian 原生 Markdown 全文。 */
function buildNodeMarkdown(node: ThinkingNodeRecord): string {
  const frontmatter = yaml.stringify({
    id: node.id, botId: node.botId, title: node.title, category: node.category,
    nodeType: node.nodeType, mandatory: node.mandatory, parentId: node.parentId,
    tags: [...node.tags], links: [...node.links], sourceUrl: node.sourceUrl, updatedAt: node.updatedAt,
  }).trimEnd();
  const cleanSummary = node.summary.trim();
  return `---\n${frontmatter}\n---\n\n${cleanSummary.length > 0 ? `${cleanSummary}\n` : ''}`;
}

/** 从 Markdown 文件前导 YAML Frontmatter 提取 `id` 字段（缺失或解析失败返回空串）。 */
function readFrontmatterNodeId(filePath: string): string {
  try {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(fs.readFileSync(filePath, 'utf8'));
    if (match === null || match[1] === undefined) return '';
    return recordUtils.readStringField({ record: recordUtils.toPlainObject(yaml.parse(match[1])), keys: ['id'] });
  } catch { return ''; }
}

/** 判断指定 Markdown 文件是否归属给定节点 ID 集合或尾缀集合。 */
function matchesTargetNodeFile(filePath: string, idSet: ReadonlySet<string>, tailSet: ReadonlySet<string>): boolean {
  const tailMatch = VAULT_NODE_FILE_RE.exec(path.basename(filePath));
  const matchedTail = tailMatch !== null && tailMatch[1] !== undefined && tailSet.has(tailMatch[1]);
  const fmId = readFrontmatterNodeId(filePath);
  return idSet.has(fmId) || (matchedTail && (fmId.length === 0 || idSet.has(fmId)));
}

/** 递归列出目录内全部 `.md` 文件绝对路径。 */
function collectMarkdownFiles(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) out.push(...collectMarkdownFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

/** 自底向上清理知识库目录树中的空子目录（保留停止根路径本身）。 */
function pruneEmptySubdirs(dirPath: string, stopRoot: string): void {
  if (!fs.existsSync(dirPath)) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmptySubdirs(path.join(dirPath, entry.name), stopRoot);
  }
  if (toPathCompareKey(dirPath) !== toPathCompareKey(stopRoot) && fs.readdirSync(dirPath).length === 0) {
    fs.rmdirSync(dirPath);
  }
}

/** 查询全部或指定机器人的思考图节点数组。 */
function queryNodes(bus: Bus, botId?: string): ThinkingNodeRecord[] {
  const cleanBot = typeof botId === 'string' ? botId.trim() : '';
  const hasBot = cleanBot.length > 0 && cleanBot !== 'all';
  let arg: { readonly sql: string; readonly params?: unknown[] } = {
    sql: 'SELECT * FROM thinking_nodes ORDER BY bot_id ASC, sort_order ASC, created_at ASC',
  };
  if (hasBot) {
    arg = {
      sql: 'SELECT * FROM thinking_nodes WHERE bot_id = ? ORDER BY sort_order ASC, created_at ASC',
      params: [cleanBot],
    };
  }
  const rows = bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll', args: [arg],
    reason: hasBot ? '按机器人读取知识库节点同步列表' : '跨机器人读取全量知识库节点列表',
  });
  return rows.map(thinkingGraphStore.rowToThinkingNode);
}

/** 计算单个机器人在 `<knowledgeRoot>/<botSlug>/` 下的节点期望磁盘路径映射。 */
function buildBotVaultPlan(
  knowledgeRoot: string, botId: string, nodes: readonly ThinkingNodeRecord[],
): { readonly botDir: string; readonly entries: readonly VaultPlanEntry[] } {
  const botDir = path.resolve(knowledgeRoot, sanitizeVaultSlug(botId, 'default'));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const entries: VaultPlanEntry[] = [];
  for (const node of nodes) {
    const ancestorSlugs: string[] = [];
    const seen = new Set<string>([node.id]);
    let curParentId = node.parentId;
    while (curParentId.length > 0 && !seen.has(curParentId)) {
      seen.add(curParentId);
      const parentNode = byId.get(curParentId);
      if (parentNode === undefined) break;
      ancestorSlugs.unshift(sanitizeVaultSlug(parentNode.title, `dir_${parentNode.id.slice(-6)}`));
      curParentId = parentNode.parentId;
    }
    const titleSlug = sanitizeVaultSlug(node.title, 'untitled');
    const absPath = path.resolve(botDir, ...ancestorSlugs, `${titleSlug}__${node.id.slice(-6)}.md`);
    if (!pathGuard.严格位于目录内({ rootPath: botDir, targetPath: absPath, allowRoot: false })) continue;
    entries.push({ node, absPath, markdown: buildNodeMarkdown(node) });
  }
  return { botDir, entries };
}

/** 将节点 Markdown 写入磁盘（内容完全一致时跳过写盘）。 */
function writeVaultFileIfChanged(absPath: string, markdown: string): boolean {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  if (fs.existsSync(absPath) && fs.readFileSync(absPath, 'utf8') === markdown) return false;
  fs.writeFileSync(absPath, markdown, 'utf8');
  return true;
}

/** 收集受指定节点及其所有下级子孙影响的节点 ID 集合（防止父标题重命名后子文件路径脱节）。 */
function collectAffectedSubtreeIds(rootId: string, nodes: readonly ThinkingNodeRecord[]): Set<string> {
  const childrenMap = new Map<string, string[]>();
  for (const item of nodes) {
    if (item.parentId.length === 0) continue;
    const kids = childrenMap.get(item.parentId) ?? [];
    kids.push(item.id);
    childrenMap.set(item.parentId, kids);
  }
  const affectedIds = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head];
    if (cur === undefined) continue;
    for (const kid of (childrenMap.get(cur) ?? []).filter((k) => !affectedIds.has(k))) {
      affectedIds.add(kid);
      queue.push(kid);
    }
  }
  return affectedIds;
}

/** 判断指定 Markdown 文件是否受系统托管（命名匹配或含 frontmatter nodeId）。 */
function isManagedVaultFile(filePath: string): boolean {
  return VAULT_NODE_FILE_RE.test(path.basename(filePath)) || readFrontmatterNodeId(filePath).length > 0;
}


// ======================================= 三、Obsidian 原生 Markdown 仓库全量/单点镜像同步 =======================================

/** 批量删除已筛选出的陈旧受控 `.md` 文件并返回删除条数。 */
function unlinkFiles(files: readonly string[]): number {
  for (const f of files) fs.unlinkSync(f);
  return files.length;
}

/** 全量同步指定机器人（或全量机器人）的 `thinking_nodes` 至原生 Obsidian 文件夹，并清除陈旧 `.md`。 */
export function syncAllNodesToVault(bus: Bus, botId?: string): KnowledgeSyncVaultResult {
  const knowledgeRoot = getKnowledgeRoot(bus, '获取或创建 knowledge 原生 Obsidian 知识库根目录');
  const trimmedBot = typeof botId === 'string' ? botId.trim() : '';
  const targetScope = trimmedBot.length > 0 && trimmedBot !== 'all' ? trimmedBot : 'all';

  const grouped = new Map<string, ThinkingNodeRecord[]>();
  for (const node of queryNodes(bus, targetScope)) {
    const list = grouped.get(node.botId) ?? [];
    list.push(node);
    grouped.set(node.botId, list);
  }
  if (targetScope !== 'all' && !grouped.has(targetScope)) grouped.set(targetScope, []);

  let writtenFiles = 0;
  let removedFiles = 0;
  const syncedDirKeys = new Set<string>();
  for (const [bId, botNodes] of grouped.entries()) {
    const plan = buildBotVaultPlan(knowledgeRoot, bId, botNodes);
    syncedDirKeys.add(toPathCompareKey(plan.botDir));
    const expectedMap = new Map(plan.entries.map((item) => [toPathCompareKey(item.absPath), item]));
    removedFiles += unlinkFiles(
      collectMarkdownFiles(plan.botDir).filter((p) => !expectedMap.has(toPathCompareKey(p)) && isManagedVaultFile(p)),
    );
    writtenFiles += plan.entries.filter((item) => writeVaultFileIfChanged(item.absPath, item.markdown)).length;
    pruneEmptySubdirs(plan.botDir, knowledgeRoot);
  }
  if (targetScope === 'all' && fs.existsSync(knowledgeRoot)) {
    for (const dirEntry of fs.readdirSync(knowledgeRoot, { withFileTypes: true })) {
      if (!dirEntry.isDirectory()) continue;
      const orphanDir = path.join(knowledgeRoot, dirEntry.name);
      if (syncedDirKeys.has(toPathCompareKey(orphanDir))) continue;
      removedFiles += unlinkFiles(collectMarkdownFiles(orphanDir).filter(isManagedVaultFile));
      pruneEmptySubdirs(orphanDir, knowledgeRoot);
    }
  }
  return { ok: true, botId: targetScope, vaultRelDir: VAULT_REL_DIR, writtenFiles, removedFiles };
}

/** 同步单个新建/更新节点及其受影响子孙节点的原生 `.md` 镜像，并清除重命名或移动产生的旧 `.md` 文件。 */
export function syncSingleNodeToVault(bus: Bus, node: ThinkingNodeRecord): void {
  const knowledgeRoot = getKnowledgeRoot(bus, '同步单个思考与知识节点至 Obsidian 原生 Markdown 仓库');
  const allBotNodes = queryNodes(bus, node.botId);
  const affectedIds = collectAffectedSubtreeIds(node.id, allBotNodes);
  const plan = buildBotVaultPlan(knowledgeRoot, node.botId, allBotNodes);

  const expectedAffected = new Map<string, VaultPlanEntry>();
  const affectedTails = new Set<string>();
  for (const item of plan.entries) {
    if (!affectedIds.has(item.node.id)) continue;
    expectedAffected.set(toPathCompareKey(item.absPath), item);
    affectedTails.add(item.node.id.slice(-6));
  }
  for (const existingFile of collectMarkdownFiles(plan.botDir)) {
    const isExpected = expectedAffected.has(toPathCompareKey(existingFile));
    if (!isExpected && matchesTargetNodeFile(existingFile, affectedIds, affectedTails)) fs.unlinkSync(existingFile);
  }
  for (const item of expectedAffected.values()) writeVaultFileIfChanged(item.absPath, item.markdown);
  pruneEmptySubdirs(plan.botDir, knowledgeRoot);
}

/** 级联删除节点后清理磁盘 `<dataDir>/knowledge/<botId>/` 中对应的 Markdown 文件及空目录。 */
export function removeNodeFilesFromVault(bus: Bus, botId: string, nodeIds: readonly string[]): void {
  if (typeof botId !== 'string' || botId.trim().length === 0 || nodeIds.length === 0) return;
  const knowledgeRoot = getKnowledgeRoot(bus, '清理已删除知识节点对应的 Obsidian Markdown 文件');
  const botDir = path.resolve(knowledgeRoot, sanitizeVaultSlug(botId, 'default'));
  const idSet = new Set(nodeIds);
  const tailSet = new Set(nodeIds.map((id) => id.slice(-6)));
  for (const existingFile of collectMarkdownFiles(botDir)) {
    if (matchesTargetNodeFile(existingFile, idSet, tailSet)) fs.unlinkSync(existingFile);
  }
  pruneEmptySubdirs(botDir, knowledgeRoot);
}


// ======================================= 四、知识库查询、单点写入与树形批量幂等导入 =======================================

/** 查询知识库文档列表（支持跨机器人、parentId、category、tag 与关键词过滤）。 */
export function listKnowledgeDocs(bus: Bus, query: KnowledgeListQuery = {}): KnowledgeListResult {
  const scopedNodes = queryNodes(bus, query.botId);
  const catSet = new Set<string>();
  const tagSet = new Set<string>();
  for (const node of scopedNodes) {
    if (node.category.length > 0) catSet.add(node.category);
    for (const tag of node.tags) tagSet.add(tag);
  }
  const qLower = typeof query.q === 'string' ? query.q.trim().toLowerCase() : '';
  const catFilter = typeof query.category === 'string' ? query.category.trim().toLowerCase() : '';
  const tagFilter = typeof query.tag === 'string' ? query.tag.trim().toLowerCase() : '';
  const items = scopedNodes.filter((node) => {
    if (query.parentId !== undefined && node.parentId !== query.parentId.trim()) return false;
    if (catFilter.length > 0 && node.category.toLowerCase() !== catFilter) return false;
    if (tagFilter.length > 0 && !node.tags.some((t) => t.toLowerCase() === tagFilter)) return false;
    if (qLower.length > 0) {
      const hay = `${node.title}\n${node.summary}\n${node.category}\n${node.tags.join(' ')}\n${node.sourceUrl}`;
      if (!hay.toLowerCase().includes(qLower)) return false;
    }
    return true;
  });
  return {
    count: items.length, vaultRelDir: VAULT_REL_DIR,
    categories: [...catSet].sort(), tags: [...tagSet].sort(), items,
  };
}

/** 读取单条知识文档详情及直属下级子文档列表。 */
export function getKnowledgeDoc(bus: Bus, id: string): KnowledgeDocDetail | undefined {
  const cleanId = id.trim();
  if (cleanId.length === 0) return undefined;
  const row = bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryOne',
    args: [{ sql: 'SELECT * FROM thinking_nodes WHERE id = ?', params: [cleanId] }], reason: '读取单个知识库文档详情',
  });
  if (row === undefined) return undefined;
  const item = thinkingGraphStore.rowToThinkingNode(row);
  const childRows = bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll',
    args: [{
      sql: 'SELECT * FROM thinking_nodes WHERE bot_id = ? AND parent_id = ? ORDER BY sort_order ASC, created_at ASC',
      params: [item.botId, item.id],
    }],
    reason: '读取知识库文档的直属下级子文档列表',
  });
  return { item, children: childRows.map(thinkingGraphStore.rowToThinkingNode) };
}

/** 创建或更新单条知识库文档（兼容 content 正文别名并同步原生 Obsidian Markdown）。 */
export function upsertKnowledgeDoc(bus: Bus, data: UpsertKnowledgeDocInput): ThinkingNodeRecord {
  const botId = recordUtils.readNonEmptyText({ value: data.botId, fallback: DEFAULT_KB_BOT_ID });
  const summary = data.summary ?? (typeof data.content === 'string' ? data.content : undefined);
  let nodeType = data.nodeType;
  if (nodeType === undefined && !data.id?.trim()) nodeType = 'knowledge';
  const saved = thinkingGraphStore.upsertThinkingNode(bus, { ...data, botId, summary, nodeType });
  syncSingleNodeToVault(bus, saved);
  return saved;
}

/** 批量幂等导入树形知识文档（按 `(botId, parentId, title)` 幂等匹配，自动脱敏凭据并全量镜像到原生 `.md` 仓库）。 */
export function batchImportKnowledgeNodes(bus: Bus, input: KnowledgeBatchImportInput): KnowledgeBatchImportResult {
  if (!recordUtils.isPlainObject(input) || !Array.isArray(input.items)) {
    throw new Error('批量导入入参必须包含 items 数组');
  }
  const botId = recordUtils.readNonEmptyText({ value: input.botId, fallback: DEFAULT_KB_BOT_ID });
  const actor = recordUtils.readNonEmptyText({ value: input.actor, fallback: 'kb-import' });
  const byParentAndTitle = new Map<string, ThinkingNodeRecord>();
  const byTitle = new Map<string, ThinkingNodeRecord>();
  for (const node of queryNodes(bus, botId)) {
    byParentAndTitle.set(`${node.parentId}\0${node.title}`, node);
    if (!byTitle.has(node.title)) byTitle.set(node.title, node);
  }

  let created = 0;
  let updated = 0;
  const importedItems: ThinkingNodeRecord[] = [];
  const visitingNodes = new Set<unknown>();

  const importSingleItem = (rawItem: KnowledgeBatchImportItem, fallbackParentId: string, depth: number): void => {
    if (!recordUtils.isPlainObject(rawItem) || typeof rawItem.title !== 'string' || visitingNodes.has(rawItem)) return;
    visitingNodes.add(rawItem);
    try {
      const cleanTitle = redactSecrets(rawItem.title).trim().slice(0, thinkingGraphStore.TITLE_MAX_CHARS);
      if (cleanTitle.length === 0) return;
      const explicitParentId = recordUtils.readNonEmptyText({ value: rawItem.parentId });
      const rawParentTitle = recordUtils.readNonEmptyText({ value: rawItem.parentTitle });
      let resolvedParentId = fallbackParentId;
      if (explicitParentId.length > 0) {
        resolvedParentId = explicitParentId;
      } else if (rawParentTitle.length > 0) {
        const cleanPt = redactSecrets(rawParentTitle).trim().slice(0, thinkingGraphStore.TITLE_MAX_CHARS);
        resolvedParentId = byTitle.get(cleanPt)?.id ?? resolvedParentId;
      }
      const existing = byParentAndTitle.get(`${resolvedParentId}\0${cleanTitle}`);
      let cleanSummary: string | undefined;
      if (typeof rawItem.content === 'string') cleanSummary = redactSecrets(rawItem.content);
      else if (typeof rawItem.summary === 'string') cleanSummary = redactSecrets(rawItem.summary);
      let cleanSourceUrl: string | undefined;
      if (typeof rawItem.sourceUrl === 'string') cleanSourceUrl = redactSecrets(rawItem.sourceUrl).trim();
      let cleanTags: string[] | undefined;
      if (Array.isArray(rawItem.tags)) {
        cleanTags = rawItem.tags
          .filter((tag): tag is string => typeof tag === 'string')
          .map((tag) => redactSecrets(tag).trim()).filter((tag) => tag.length > 0);
      }
      let resolvedNodeType = rawItem.nodeType;
      if (resolvedNodeType === undefined && existing === undefined) resolvedNodeType = 'knowledge';
      const saved = thinkingGraphStore.upsertThinkingNode(bus, {
        id: existing?.id, botId, parentId: resolvedParentId, nodeType: resolvedNodeType,
        category: rawItem.category, title: cleanTitle, summary: cleanSummary, mandatory: rawItem.mandatory,
        sortOrder: rawItem.sortOrder, tags: cleanTags, links: rawItem.links, sourceUrl: cleanSourceUrl, actor,
      });
      if (existing !== undefined) updated += 1; else created += 1;
      byParentAndTitle.set(`${saved.parentId}\0${saved.title}`, saved);
      byTitle.set(saved.title, saved);
      importedItems.push(saved);
      if (Array.isArray(rawItem.children) && rawItem.children.length > 0) {
        importLayer(rawItem.children, saved.id, depth + 1);
      }
    } finally {
      visitingNodes.delete(rawItem);
    }
  };
  const importLayer = (list: readonly KnowledgeBatchImportItem[], fallbackParentId: string, depth: number): void => {
    if (depth > MAX_IMPORT_DEPTH) throw new Error(`知识库批量导入树形嵌套超过最大深度 ${String(MAX_IMPORT_DEPTH)}`);
    for (const rawItem of list) importSingleItem(rawItem, fallbackParentId, depth);
  };

  importLayer(input.items, '', 0);
  const syncRes = syncAllNodesToVault(bus, botId);
  return {
    ok: true, botId, created, updated,
    total: importedItems.length, syncedFiles: syncRes.writtenFiles, items: importedItems,
  };
}
