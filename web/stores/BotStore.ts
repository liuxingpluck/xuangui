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


// ======================================= 本地存储键常量与 Store 状态契约 =======================================

const SELECTED_BOT_KEY = 'jimubots.web.selectedBot';
const SELECTED_MODEL_BY_BOT_KEY = 'jimubots.web.selectedModelByBot';

interface BotStoreState {
  readonly health: types.HealthInfo | undefined; readonly online: boolean;
  readonly bots: readonly types.BotProfile[]; readonly groups: readonly apiClient.GroupRoomItem[];
  readonly models: readonly types.ModelOptionItem[]; readonly tools: readonly types.ToolCatalogEntry[];
  readonly selectedBotId: string; readonly selectedModelByBot: Readonly<Record<string, string>>;
  readonly loadingBots: boolean;
  readonly loadHealth: (input?: { readonly silent?: boolean }) => Promise<void>;
  readonly loadBots: (input?: { readonly silent?: boolean }) => Promise<string>;
  readonly loadGroups: (input?: { readonly silent?: boolean }) => Promise<readonly apiClient.GroupRoomItem[]>;
  readonly loadModels: (input?: { readonly silent?: boolean }) => Promise<void>;
  readonly loadTools: (input?: { readonly silent?: boolean }) => Promise<void>;
  readonly selectBot: (input: { readonly botId: string }) => boolean;
  readonly selectBotModel: (input: { readonly botId: string; readonly model: string }) => void;
  readonly upsertBotProfile: (input: { readonly bot: types.BotProfile }) => void;
}


// ======================================= 持久化读取、名称解析辅助与 Zustand Store 实例 =======================================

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
  readonly bots: readonly types.BotProfile[]; readonly groups: readonly apiClient.GroupRoomItem[];
  readonly targetId: string; readonly fallback?: string;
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
  selectedModelByBot: readSavedModelByBot(), loadingBots: false,

  async loadHealth(input): Promise<void> {
    try {
      const health = await apiClient.fetchHealth({ silent: input?.silent === true });
      set({ health, online: health.ok === true });
    } catch { set({ online: false }); }
  },

  async loadBots(input): Promise<string> {
    const silent = input?.silent === true;
    set({ loadingBots: true });
    try {
      const [bots, groups] = await Promise.all([
        apiClient.fetchBots({ silent }),
        apiClient.fetchGroups({ silent }).catch(() => get().groups),
      ]);
      const cur = get().selectedBotId;
      const hitCur = cur.length > 0 && (bots.some((i) => i.id === cur) || groups.some((i) => i.id === cur));
      let resolvedId = bots[0]?.id ?? groups[0]?.id ?? '';
      if (hitCur) resolvedId = cur;
      if (resolvedId) commonUtils.writeStorageString({ key: SELECTED_BOT_KEY, value: resolvedId });
      set({ bots, groups, selectedBotId: resolvedId, loadingBots: false });
      return resolvedId;
    } catch { set({ loadingBots: false }); return get().selectedBotId; }
  },

  async loadGroups(input): Promise<readonly apiClient.GroupRoomItem[]> {
    try {
      const groups = await apiClient.fetchGroups({ silent: input?.silent === true });
      set({ groups });
      return groups;
    } catch { return get().groups; }
  },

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

  async loadModels(input): Promise<void> {
    try {
      const models = await apiClient.fetchModels({ silent: input?.silent === true });
      set({ models });
    } catch { /* 忽略目录加载异常 */ }
  },
  async loadTools(input): Promise<void> {
    try {
      const tools = await apiClient.fetchTools({ silent: input?.silent === true });
      set({ tools });
    } catch { /* 忽略工具加载异常 */ }
  },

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

  upsertBotProfile(input): void {
    const bots = get().bots;
    const has = bots.some((i) => i.id === input.bot.id);
    set({ bots: has ? bots.map((i) => (i.id === input.bot.id ? input.bot : i)) : [...bots, input.bot] });
  },
}));
