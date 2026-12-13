/**
 * 积木 AI 层次化知识库查询与原生 Obsidian Markdown 文件夹双向镜像同步模块（v0.8.106）：
 * 1. 核心职责：将 `thinking_nodes` 全量或单节点实时镜像为 `<dataDir>/knowledge/<botId>/<ancestor>/<title>__<tail6>.md`，
 *    并在重命名、移动父级或级联删除时自动清理陈旧 `.md` 文件及空目录；
 * 2. 查询与导入：提供跨机器人/多维条件查询、单文档详情与子文档查询、凭据脱敏与树形批量幂等导入；
 * 3. 核心导出：`redactSecrets`、`syncAllNodesToVault`、`syncSingleNodeToVault`、`removeNodeFilesFromVault`、
 *    `listKnowledgeDocs`、`getKnowledgeDoc`、`upsertKnowledgeDoc`、`batchImportKnowledgeNodes`；
 * 4. 上下游协作：由 `src/plugins/decision/Index.ts` 统一暴露，依赖 `ThinkingGraphStore.ts` 读写数据库节点。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'yaml';
import type { Bus } from '../../Bus.ts';
import type {
  KnowledgeBatchImportInput,
  KnowledgeBatchImportItem,
  KnowledgeBatchImportResult,
  KnowledgeDocDetail,
  KnowledgeListQuery,
  KnowledgeListResult,
  KnowledgeSyncVaultResult,
  ThinkingNodeRecord,
  UpsertKnowledgeDocInput,
} from '../../types/Types.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as thinkingGraphStore from './ThinkingGraphStore.ts';

//==========================================================
// 一、知识库路径、凭据脱敏正则与落盘规划类型
//==========================================================

/** 默认知识库归属机器人 ID。 */
const DEFAULT_KB_BOT_ID = 'xiaohe';

/** 知识库磁盘镜像相对根目录名称。 */
const VAULT_REL_DIR = 'knowledge/';

/** 匹配托管知识库 Markdown 文件名后缀的正则（`__<idTail6>.md`）。 */
const VAULT_NODE_FILE_RE = /__([A-Za-z0-9_-]{4,12})\.md$/u;

/** 匹配外部应用 ID（如飞书 `cli_...`）凭据前缀的脱敏正则。 */
const CLI_SECRET_RE = /\bcli_[A-Za-z0-9]{8,}\b/gu;

/** 匹配常见 `api-key` / `app-secret` / `access-token` / `private-key` 键值对（含 JSON 引号键名）的脱敏正则。 */
const HYPHEN_SECRET_KV_RE = new RegExp(
  '(["\']?(?:app[-_]?secret|api[-_]?key|access[-_]?token|private[-_]?key)["\']?\\s*[:=]\\s*)'
  + '(?:"[^"\\r\\n]*"|\'[^\'\\r\\n]*\'|[^\\s,;}\\]\\r\\n]+)',
  'giu',
);

/** 批量导入树形结构允许的最大递归层深（防止异常深层嵌套栈溢出）。 */
const MAX_IMPORT_DEPTH = 32;

/** 单节点镜像落盘规划项。 */
interface VaultPlanEntry {
  readonly node: ThinkingNodeRecord;                                  /** 思考与知识库节点记录 */
  readonly absPath: string;                                           /** 目标 Markdown 绝对路径 */
  readonly markdown: string;                                          /** 生成的 Markdown 全文 */
}

//==========================================================
// 二、凭据脱敏、路径清洗与磁盘文件扫描辅助
//==========================================================

/** 统一擦除文本中的 API 密钥、Bearer 令牌、`app_secret`、`api_key` 与 `cli_*` 敏感凭据。 */
export function redactSecrets(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  return recordUtils
    .scrubSecretText({ text })
    .replace(HYPHEN_SECRET_KV_RE, '$1***')
    .replace(CLI_SECRET_RE, 'cli_***');
}

/** 将标题或机器人标识清洗为跨平台安全的文件夹或文件名段（<= 60 字符）。 */
function sanitizeVaultSlug(raw: string, fallback: string): string {
  let stripped = '';
  for (let i = 0; i < raw.length; i += 1) {
    stripped += raw.charCodeAt(i) < 32 ? '-' : (raw[i] ?? '');
  }
  const clean = stripped
    .replace(/[<>:"/\\|?*]/gu, '-')
    .replace(/\.{2,}/gu, '.')
    .replace(/\s+/gu, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/gu, '')
    .slice(0, 60)
    .trim();
  if (clean.length === 0 || clean === '.' || clean === '..') return fallback;
  if (pathGuard.RESERVED_DEVICE_RE.test(clean)) return `${clean}_doc`;
  return clean;
}

/** 归一化路径比较键（Windows 下转为小写以便精确比对新旧文件路径）。 */
function toPathCompareKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 按节点数据生成带 YAML Frontmatter 的 Obsidian 原生 Markdown 全文。 */
function buildNodeMarkdown(node: ThinkingNodeRecord): string {
  const frontmatter = yaml.stringify({
    id: node.id, botId: node.botId, title: node.title, category: node.category,
    nodeType: node.nodeType, mandatory: node.mandatory, parentId: node.parentId,
    tags: [...node.tags], links: [...node.links], sourceUrl: node.sourceUrl, updatedAt: node.updatedAt,
  }).trimEnd();
  const cleanSummary = node.summary.trim();
  const body = cleanSummary.length > 0 ? `${cleanSummary}\n` : '';
  return `---\n${frontmatter}\n---\n\n${body}`;
}

/** 从 Markdown 文件前导 YAML Frontmatter 提取 `id` 字段（缺失或解析失败返回空串）。 */
function readFrontmatterNodeId(filePath: string): string {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(raw);
    if (match === null || match[1] === undefined) return '';
    const parsed: unknown = yaml.parse(match[1]);
    return recordUtils.readStringField({ record: recordUtils.toPlainObject(parsed), keys: ['id'] });
  } catch {
    return '';
  }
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
  if (toPathCompareKey(dirPath) === toPathCompareKey(stopRoot)) return;
  if (fs.readdirSync(dirPath).length === 0) fs.rmdirSync(dirPath);
}

/** 查询全部或指定机器人的思考图节点数组。 */
function queryNodes(bus: Bus, botId?: string): ThinkingNodeRecord[] {
  const cleanBot = typeof botId === 'string' ? botId.trim() : '';
  if (cleanBot.length > 0 && cleanBot !== 'all') {
    const rows = bus.CallFn({
      from: 'decision', plugin: 'store', fn: 'queryAll',
      args: [{
        sql: 'SELECT * FROM thinking_nodes WHERE bot_id = ? ORDER BY sort_order ASC, created_at ASC',
        params: [cleanBot],
      }],
      reason: '按机器人读取知识库节点同步列表',
    });
    return rows.map(thinkingGraphStore.rowToThinkingNode);
  }
  const allRows = bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll',
    args: [{ sql: 'SELECT * FROM thinking_nodes ORDER BY bot_id ASC, sort_order ASC, created_at ASC' }],
    reason: '跨机器人读取全量知识库节点列表',
  });
  return allRows.map(thinkingGraphStore.rowToThinkingNode);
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
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    if (cur === undefined) continue;
    const unseenKids = (childrenMap.get(cur) ?? []).filter((kid) => !affectedIds.has(kid));
    for (const kid of unseenKids) {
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

//==========================================================
// 三、Obsidian 原生 Markdown 仓库全量/单点镜像同步
//==========================================================

/** 全量同步指定机器人（或全量机器人）的 `thinking_nodes` 至原生 Obsidian 文件夹，并清除陈旧 `.md`。 */
export function syncAllNodesToVault(bus: Bus, botId?: string): KnowledgeSyncVaultResult {
  // 1. 获取 knowledge 根目录并按机器人维度分组整理数据库节点
  const knowledgeRoot = bus.CallFn({
    from: 'decision', plugin: 'resources', fn: 'getRuntimeDir', args: ['knowledge'],
    reason: '获取或创建 knowledge 原生 Obsidian 知识库根目录',
  });
  let targetScope = 'all';
  if (typeof botId === 'string' && botId.trim().length > 0 && botId.trim() !== 'all') targetScope = botId.trim();

  const grouped = new Map<string, ThinkingNodeRecord[]>();
  for (const node of queryNodes(bus, targetScope)) {
    const list = grouped.get(node.botId) ?? [];
    list.push(node);
    grouped.set(node.botId, list);
  }
  if (targetScope !== 'all' && !grouped.has(targetScope)) grouped.set(targetScope, []);


  // 2. 逐机器人比对期望文件清单，先删陈旧托管文件再增量写盘并清理空子目录
  let writtenFiles = 0;
  let removedFiles = 0;
  const syncedDirKeys = new Set<string>();
  for (const [bId, botNodes] of grouped.entries()) {
    const plan = buildBotVaultPlan(knowledgeRoot, bId, botNodes);
    syncedDirKeys.add(toPathCompareKey(plan.botDir));
    const expectedMap = new Map(plan.entries.map((item) => [toPathCompareKey(item.absPath), item]));
    const staleFiles = collectMarkdownFiles(plan.botDir)
      .filter((f) => !expectedMap.has(toPathCompareKey(f)) && isManagedVaultFile(f));
    for (const staleFile of staleFiles) {
      fs.unlinkSync(staleFile);
      removedFiles += 1;
    }
    const changedItems = plan.entries.filter((item) => writeVaultFileIfChanged(item.absPath, item.markdown));
    writtenFiles += changedItems.length;
    pruneEmptySubdirs(plan.botDir, knowledgeRoot);
  }


  // 3. 全量同步模式下，继续清理已无任何数据库节点的孤儿机器人目录中的托管 `.md`
  if (targetScope !== 'all' || !fs.existsSync(knowledgeRoot)) {
    return { ok: true, botId: targetScope, vaultRelDir: VAULT_REL_DIR, writtenFiles, removedFiles };
  }
  for (const dirEntry of fs.readdirSync(knowledgeRoot, { withFileTypes: true })) {
    if (!dirEntry.isDirectory()) continue;
    const orphanDir = path.join(knowledgeRoot, dirEntry.name);
    if (syncedDirKeys.has(toPathCompareKey(orphanDir))) continue;
    for (const staleFile of collectMarkdownFiles(orphanDir).filter(isManagedVaultFile)) {
      fs.unlinkSync(staleFile);
      removedFiles += 1;
    }
    pruneEmptySubdirs(orphanDir, knowledgeRoot);
  }
  return { ok: true, botId: targetScope, vaultRelDir: VAULT_REL_DIR, writtenFiles, removedFiles };
}

/** 同步单个新建/更新节点及其受影响子孙节点的原生 `.md` 镜像，并清除重命名或移动产生的旧 `.md` 文件。 */
export function syncSingleNodeToVault(bus: Bus, node: ThinkingNodeRecord): void {
  const knowledgeRoot = bus.CallFn({
    from: 'decision', plugin: 'resources', fn: 'getRuntimeDir', args: ['knowledge'],
    reason: '同步单个思考与知识节点至 Obsidian 原生 Markdown 仓库',
  });
  const allBotNodes = queryNodes(bus, node.botId);
  const affectedIds = collectAffectedSubtreeIds(node.id, allBotNodes);
  const plan = buildBotVaultPlan(knowledgeRoot, node.botId, allBotNodes);

  const expectedAffected = new Map<string, VaultPlanEntry>();
  const affectedTails = new Set<string>();
  for (const item of plan.entries) {
    if (affectedIds.has(item.node.id)) {
      expectedAffected.set(toPathCompareKey(item.absPath), item);
      affectedTails.add(item.node.id.slice(-6));
    }
  }
  for (const existingFile of collectMarkdownFiles(plan.botDir)) {
    if (expectedAffected.has(toPathCompareKey(existingFile))) continue;
    const tailMatch = VAULT_NODE_FILE_RE.exec(path.basename(existingFile));
    const matchedTail = tailMatch !== null && tailMatch[1] !== undefined && affectedTails.has(tailMatch[1]);
    const fmId = readFrontmatterNodeId(existingFile);
    if (affectedIds.has(fmId) || (matchedTail && (fmId.length === 0 || affectedIds.has(fmId)))) {
      fs.unlinkSync(existingFile);
    }
  }
  for (const item of expectedAffected.values()) writeVaultFileIfChanged(item.absPath, item.markdown);
  pruneEmptySubdirs(plan.botDir, knowledgeRoot);
}

/** 级联删除节点后清理磁盘 `<dataDir>/knowledge/<botId>/` 中对应的 Markdown 文件及空目录。 */
export function removeNodeFilesFromVault(bus: Bus, botId: string, nodeIds: readonly string[]): void {
  if (typeof botId !== 'string' || botId.trim().length === 0 || nodeIds.length === 0) return;
  const knowledgeRoot = bus.CallFn({
    from: 'decision', plugin: 'resources', fn: 'getRuntimeDir', args: ['knowledge'],
    reason: '清理已删除知识节点对应的 Obsidian Markdown 文件',
  });
  const botDir = path.resolve(knowledgeRoot, sanitizeVaultSlug(botId, 'default'));
  const idSet = new Set(nodeIds);
  const tailSet = new Set(nodeIds.map((id) => id.slice(-6)));
  for (const existingFile of collectMarkdownFiles(botDir)) {
    const tailMatch = VAULT_NODE_FILE_RE.exec(path.basename(existingFile));
    const matchedTail = tailMatch !== null && tailMatch[1] !== undefined && tailSet.has(tailMatch[1]);
    const fmId = readFrontmatterNodeId(existingFile);
    if (idSet.has(fmId) || (matchedTail && (fmId.length === 0 || idSet.has(fmId)))) {
      fs.unlinkSync(existingFile);
    }
  }
  pruneEmptySubdirs(botDir, knowledgeRoot);
}

//==========================================================
// 四、知识库查询、单点写入与树形批量幂等导入
//==========================================================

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
  let botId = typeof data.botId === 'string' ? data.botId.trim() : '';
  if (botId.length === 0) botId = DEFAULT_KB_BOT_ID;
  let summary = data.summary;
  if (summary === undefined && typeof data.content === 'string') summary = data.content;
  let nodeType = data.nodeType;
  if (nodeType === undefined && (data.id === undefined || data.id.trim().length === 0)) nodeType = 'knowledge';
  const saved = thinkingGraphStore.upsertThinkingNode(bus, { ...data, botId, summary, nodeType });
  syncSingleNodeToVault(bus, saved);
  return saved;
}

/** 批量幂等导入树形知识文档（按 `(botId, parentId, title)` 幂等匹配，自动脱敏凭据并全量镜像到原生 `.md` 仓库）。 */
export function batchImportKnowledgeNodes(bus: Bus, input: KnowledgeBatchImportInput): KnowledgeBatchImportResult {
  // 1. 校验入参并预建该机器人既有节点的幂等匹配索引（按 parentId+title 与 title 双索引）
  if (!recordUtils.isPlainObject(input) || !Array.isArray(input.items)) {
    throw new Error('批量导入入参必须包含 items 数组');
  }
  let botId = DEFAULT_KB_BOT_ID;
  if (typeof input.botId === 'string' && input.botId.trim().length > 0) botId = input.botId.trim();
  let actor = 'kb-import';
  if (typeof input.actor === 'string' && input.actor.trim().length > 0) actor = input.actor.trim();

  const byParentAndTitle = new Map<string, ThinkingNodeRecord>();
  const byTitle = new Map<string, ThinkingNodeRecord>();
  for (const node of queryNodes(bus, botId)) {
    byParentAndTitle.set(`${node.parentId}\0${node.title}`, node);
    if (!byTitle.has(node.title)) byTitle.set(node.title, node);
  }


  // 2. 定义带环路检测与深度上限的递归树形导入器（逐节点脱敏落库并继续下钻 children）
  let created = 0;
  let updated = 0;
  const importedItems: ThinkingNodeRecord[] = [];
  const visitingNodes = new Set<unknown>();

  /** 导入单条树形知识节点并递归下钻其子条目（含防环路引用保护）。 */
  const importSingleItem = (rawItem: KnowledgeBatchImportItem, fallbackParentId: string, depth: number): void => {
    if (!recordUtils.isPlainObject(rawItem) || typeof rawItem.title !== 'string') return;
    if (visitingNodes.has(rawItem)) return;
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
          .map((tag) => redactSecrets(tag).trim())
          .filter((tag) => tag.length > 0);
      }
      let resolvedNodeType = rawItem.nodeType;
      if (resolvedNodeType === undefined && existing === undefined) resolvedNodeType = 'knowledge';

      const saved = thinkingGraphStore.upsertThinkingNode(bus, {
        id: existing?.id, botId, parentId: resolvedParentId, nodeType: resolvedNodeType,
        category: rawItem.category, title: cleanTitle, summary: cleanSummary, mandatory: rawItem.mandatory,
        sortOrder: rawItem.sortOrder, tags: cleanTags, links: rawItem.links, sourceUrl: cleanSourceUrl, actor,
      });
      if (existing !== undefined) updated += 1;
      else created += 1;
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

  /** 递归导入单层知识条目列表并强校验最大递归层深。 */
  const importLayer = (list: readonly KnowledgeBatchImportItem[], fallbackParentId: string, depth: number): void => {
    if (depth > MAX_IMPORT_DEPTH) {
      throw new Error(`知识库批量导入树形嵌套超过最大深度 ${String(MAX_IMPORT_DEPTH)}`);
    }
    for (const rawItem of list) importSingleItem(rawItem, fallbackParentId, depth);
  };


  // 3. 执行树形落库后全量同步至原生 Obsidian 磁盘仓库
  importLayer(input.items, '', 0);
  const syncRes = syncAllNodesToVault(bus, botId);
  return {
    ok: true, botId, created, updated,
    total: importedItems.length, syncedFiles: syncRes.writtenFiles, items: importedItems,
  };
}
