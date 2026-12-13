/**
 * 积木 AI 机器人、多 AI 群聊、模型/工具目录与服务健康态全局状态切片（Zustand 5）。
 * 1. 核心职责：统一管理服务健康探针、在线机器人列表、多 AI 群聊列表、模型目录、工具目录及当前选中目标。
 * 2. 持久化偏好：将当前选中机器人与按机器人隔离的模型覆盖偏好自动写入浏览器 localStorage。
 * 3. 调用方：`App.tsx`、聊天对话视图、多工作区视图、设置页与移动端视图。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';

//==========================================================
// 本地存储键常量与 Store 状态契约
//==========================================================

/** 当前激活机器人/群聊 ID 的 localStorage 持久化键名。 */
const SELECTED_BOT_KEY = 'jimubots.web.selectedBot';

/** 按机器人 ID 隔离存储的选定模型覆盖表 localStorage 键名。 */
const SELECTED_MODEL_BY_BOT_KEY = 'jimubots.web.selectedModelByBot';

/** 机器人、目录与服务健康状态切片契约。 */
export interface BotStoreState {
  readonly health: types.HealthInfo | undefined;                  /** 最近一次拉取到的服务端健康摘要 */
  readonly online: boolean;                                       /** 后端服务是否在线可用 */
  readonly bots: readonly types.BotProfile[];                     /** 全部可用机器人清单 */
  readonly groups: readonly apiClient.GroupRoomItem[];            /** 已创建的多 AI 群聊配置清单 */
  readonly models: readonly types.ModelOptionItem[];              /** 全部供应商脱敏可用模型清单 */
  readonly tools: readonly types.ToolCatalogEntry[];              /** 后端已注册的全部工具目录清单 */
  readonly selectedBotId: string;                                 /** 当前选中的激活机器人或群聊 ID */
  readonly selectedModelByBot: Readonly<Record<string, string>>;  /** 按机器人缓存的模型覆盖映射表 */
  readonly loadingBots: boolean;                                  /** 是否正在拉取机器人列表 */
  readonly loadingGroups: boolean;                                /** 是否正在拉取多 AI 群聊列表 */
  /** 探测后端服务健康摘要与在线状态 */
  readonly loadHealth: (input?: { readonly silent?: boolean }) => Promise<void>;
  /** 拉取全部机器人列表并返回当前有效选中 ID */
  readonly loadBots: (input?: { readonly silent?: boolean }) => Promise<string>;
  /** 拉取全部多 AI 群聊配置列表 */
  readonly loadGroups: (input?: { readonly silent?: boolean }) => Promise<readonly apiClient.GroupRoomItem[]>;
  /** 根据机器人或群聊 ID 解析可读展示名称 */
  readonly getTargetDisplayName: (input: { readonly targetId: string; readonly fallback?: string }) => string;
  /** 拉取全量脱敏可用模型目录 */
  readonly loadModels: (input?: { readonly silent?: boolean }) => Promise<void>;
  /** 拉取服务端已注册工具目录清单 */
  readonly loadTools: (input?: { readonly silent?: boolean }) => Promise<void>;
  /** 切换当前选中的机器人或群聊并返回是否实际变更 */
  readonly selectBot: (input: { readonly botId: string }) => boolean;
  /** 为指定机器人保存本地首选模型覆盖项 */
  readonly selectBotModel: (input: { readonly botId: string; readonly model: string }) => void;
  /** 在本地机器人列表中原地更新或追加单条配置 */
  readonly upsertBotProfile: (input: { readonly bot: types.BotProfile }) => void;
}

//==========================================================
// 持久化读取、名称解析辅助与 Zustand Store 实例
//==========================================================

/** 从 localStorage 安全读取按机器人保存的模型覆盖映射表。 */
function readSavedModelByBot(): Record<string, string> {
  const parsed = commonUtils.readStorageJsonObject({ key: SELECTED_MODEL_BY_BOT_KEY });
  if (!parsed) return {};
  const out: Record<string, string> = {};
  for (const [botId, modelVal] of Object.entries(parsed)) {
    if (commonUtils.isReservedProtoKey({ key: botId }) || typeof modelVal !== 'string') continue;
    const b = botId.trim();
    const m = modelVal.trim();
    if (b && m) out[b] = m;
  }
  return out;
}

/** 按 ID 从机器人列表与多 AI 群聊列表中解析人类可读展示名称。 */
export function getBotOrGroupName(input: {
  readonly bots: readonly types.BotProfile[];
  readonly groups: readonly apiClient.GroupRoomItem[];
  readonly targetId: string;
  readonly fallback?: string;
}): string {
  const cleanId = input.targetId.trim();
  if (cleanId) {
    const bot = input.bots.find((i) => i.id === cleanId);
    if (bot?.name.trim()) return bot.name.trim();
    const grp = input.groups.find((i) => i.id === cleanId);
    if (grp?.name.trim()) return grp.name.trim();
  }
  return input.fallback?.trim() || cleanId;
}

/** 全局机器人、目录与服务健康态 Zustand 5 Store 实例。 */
export const useBotStore = zustand.create<BotStoreState>((set, get) => ({
  health: undefined, online: false, bots: [], groups: [], models: [], tools: [],
  selectedBotId: commonUtils.readStorageString({ key: SELECTED_BOT_KEY }).trim(),
  selectedModelByBot: readSavedModelByBot(), loadingBots: false, loadingGroups: false,

  /** 拉取后端 /api/health 服务健康态与在线插件列表。 */
  async loadHealth(input): Promise<void> {
    try {
      const health = await apiClient.fetchHealth({ silent: input?.silent === true });
      set({ health, online: health.ok === true });
    } catch {
      set({ online: false });
    }
  },

  /** 拉取后端机器人清单并同步刷新多 AI 群聊，自动兼容已选中的机器人或群聊 ID。 */
  async loadBots(input): Promise<string> {
    // 1. 并发拉取机器人列表与群聊列表（群聊异常时保留旧值降级）
    const silent = input?.silent === true;
    set({ loadingBots: true });
    try {
      const [bots, groups] = await Promise.all([
        apiClient.fetchBots({ silent }),
        apiClient.fetchGroups({ silent }).catch(() => get().groups),
      ]);


      // 2. 校验当前选中目标是否仍有效，否则回落首个机器人或群聊并落盘
      const cur = get().selectedBotId;
      const hitCur = cur.length > 0 && (bots.some((i) => i.id === cur) || groups.some((i) => i.id === cur));
      let resolvedId = bots[0]?.id ?? groups[0]?.id ?? '';
      if (hitCur) resolvedId = cur;
      if (resolvedId) commonUtils.writeStorageString({ key: SELECTED_BOT_KEY, value: resolvedId });
      set({ bots, groups, selectedBotId: resolvedId, loadingBots: false });
      return resolvedId;
    } catch {
      set({ loadingBots: false });
      return get().selectedBotId;
    }
  },

  /** 独立拉取后端多 AI 群聊配置列表。 */
  async loadGroups(input): Promise<readonly apiClient.GroupRoomItem[]> {
    set({ loadingGroups: true });
    try {
      const groups = await apiClient.fetchGroups({ silent: input?.silent === true });
      set({ groups, loadingGroups: false });
      return groups;
    } catch {
      set({ loadingGroups: false });
      return get().groups;
    }
  },

  /** 按 ID 解析当前机器人或群聊的人类可读展示名称。 */
  getTargetDisplayName(input): string {
    return getBotOrGroupName({
      bots: get().bots, groups: get().groups, targetId: input.targetId, fallback: input.fallback,
    });
  },

  /** 切换当前选中的对话机器人并记录低频显式动作日志。 */
  selectBot(input): boolean {
    const cleanId = input.botId.trim();
    if (!cleanId || cleanId === get().selectedBotId) return false;
    commonUtils.writeStorageString({ key: SELECTED_BOT_KEY, value: cleanId });
    set({ selectedBotId: cleanId });
    logger.logLine({
      tag: 'ACTION', from: 'BotStore', target: 'selectBot', reason: '用户切换当前对话机器人', detail: cleanId,
    });
    return true;
  },

  /** 拉取全部可用供应商脱敏模型目录与已注册工具清单。 */
  async loadModels(input): Promise<void> {
    try {
      const models = await apiClient.fetchModels({ silent: input?.silent === true });
      set({ models });
    } catch { return; }
  },
  async loadTools(input): Promise<void> {
    try {
      const tools = await apiClient.fetchTools({ silent: input?.silent === true });
      set({ tools });
    } catch { return; }
  },

  /** 按机器人保存并切换当前选定模型，并输出一条显式动作日志。 */
  selectBotModel(input): void {
    const b = input.botId.trim();
    const m = input.model.trim();
    if (!b || !m || get().selectedModelByBot[b] === m) return;
    const nextMap = { ...get().selectedModelByBot, [b]: m };
    commonUtils.writeStorageJson({ key: SELECTED_MODEL_BY_BOT_KEY, value: nextMap });
    set({ selectedModelByBot: nextMap });
    logger.logLine({
      tag: 'ACTION', from: 'BotStore', target: 'selectBotModel', reason: '用户切换机器人选定模型', detail: `${b} -> ${m}`,
    });
  },

  /** 原地替换本地已保存的最新机器人配置快照。 */
  upsertBotProfile(input): void {
    const bots = get().bots;
    const has = bots.some((i) => i.id === input.bot.id);
    set({ bots: has ? bots.map((i) => (i.id === input.bot.id ? input.bot : i)) : [...bots, input.bot] });
  },
}));
