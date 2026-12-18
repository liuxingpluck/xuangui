/** 模型目录与会话共用同一套思考档位。只在请求模型目录时探测，收件和派生子会话只读缓存与配置。 */
import type { Bus } from '../Bus.ts';
import type { ConfigSnapshot, ProviderConfig, ThinkingEffort } from '../types/Types.ts';
import * as recordUtils from './RecordUtils.ts';

type Levels = readonly Exclude<ThinkingEffort, 'default'>[];
type ModelLevels = ReadonlyMap<string, Levels>;
const V100_DEFAULT_THINKING_LEVELS: Levels = ['none', 'low', 'medium', 'high'];

/** 判断是否为 V100 本地推理供应商（providerId 为 v100_local 或 baseUrl 包含 :18080）。 */
function isV100LocalProvider(providerId: string, provider: ProviderConfig | undefined): boolean {
  if (providerId === 'v100_local') return true;
  return typeof provider?.baseUrl === 'string' && provider.baseUrl.includes(':18080');
}

// 同一份供应商配置共享一次请求。配置重载或另一应用使用同名供应商时，缓存自然隔离。
const cache = new WeakMap<ProviderConfig, { expiresAt: number; models?: ModelLevels }>();
const pending = new WeakMap<ProviderConfig, Promise<ModelLevels | undefined>>();


// ======================================= 探测供应商能力 =======================================
/** 缓存 /models 60 秒。请求失败时等 15 秒再尝试，期间可继续用静态配置。 */
async function probeProviderCapabilities(provider: ProviderConfig): Promise<void> {
  if (provider.api !== 'openai-completions' || !provider.baseUrl.trim()) return;
  if (!provider.models.some((m) => m.trim())) return;
  if ((cache.get(provider)?.expiresAt ?? 0) > Date.now()) return;
  const existing = pending.get(provider);
  if (existing) { await existing; return; }

  const task = 读取模型列表(provider);
  pending.set(provider, task);
  try {
    const models = await task;
    cache.set(provider, { models, expiresAt: Date.now() + (models ? 60_000 : 15_000) });
  } finally {
    pending.delete(provider);
  }
}


/** 只读取模型名和支持的档位。建议英文：fetchModelLevels */
async function 读取模型列表(provider: ProviderConfig): Promise<ModelLevels | undefined> {
  try {
    const base = provider.baseUrl.trim().replace(/\/+$/u, '').replace(/(?:\/chat\/completions|\/models)$/u, '');
    const url = new URL(base + '/models');
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (provider.apiKey.trim()) headers.authorization = 'Bearer ' + provider.apiKey.trim();
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(1200) });
    if (!response.ok) return;
    const payload: unknown = await response.json();
    const { data } = recordUtils.toPlainObject(payload);
    if (!Array.isArray(data)) return;
    const models = new Map<string, Levels>();
    for (const raw of data) {
      const item = recordUtils.toPlainObject(raw);
      const id = recordUtils.readStringField({ record: item, keys: ['id'] });
      if (!id) continue;
      let levels = recordUtils.normalizeThinkingLevelList(item.reasoning_levels);
      if (!levels.length && Array.isArray(item.supported_reasoning_levels)) {
        const supported = item.supported_reasoning_levels.map((e) => recordUtils.toPlainObject(e).effort);
        levels = recordUtils.normalizeThinkingLevelList(supported);
      }
      if (item.reasoning === false) {
        models.set(id, []);
      } else if (levels.length > 0) {
        models.set(id, levels);
      }
    }
    return models;
  } catch {
    return undefined;
  }
}


// ======================================= 选择思考档位 =======================================
/** 空数组表示明确没有可用档位，undefined 表示没有声明。建议英文：getThinkingLevels */
function 读取档位({ config, model }: { config: ConfigSnapshot; model: string }): Levels | undefined {
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) return;
  const id = model.slice(0, slash).trim();
  const name = model.slice(slash + 1).trim();
  const provider = config.providers[id];
  if (provider?.api === 'external-relay') return [];
  const cached = cache.get(provider);
  if (cached && cached.expiresAt > Date.now()) {
    const levels = cached.models?.get(name);
    if (levels) return levels;
  }
  const providers = recordUtils.toPlainObject(config.raw.providers);
  const meta = recordUtils.toPlainObject(recordUtils.toPlainObject(providers[id]).model_meta);
  const modelMetaEntry = recordUtils.toPlainObject(meta[name]);
  if (modelMetaEntry.reasoning === false || modelMetaEntry.thinking === false) return [];
  const { thinking } = modelMetaEntry;
  if (Array.isArray(thinking)) return recordUtils.normalizeThinkingLevelList(thinking);
  if (isV100LocalProvider(id, provider)) return V100_DEFAULT_THINKING_LEVELS;
  return undefined;
}


/** 显式指定优先。未指定时选次高档，只有完全未知的模型才使用调用方的兜底档位。建议英文：resolveThinkingEffort */
export function 解析思考档位(input: {
  bus: Bus;                     /** 读取配置的总线 */
  from: string;                 /** 调用模块 */
  model: string;                /** 供应商和模型名 */
  requested?: unknown;          /** 调用方指定档位 */
  fallback?: ThinkingEffort;    /** 无能力声明时的默认值 */
}): ThinkingEffort {
  const requested = recordUtils.normalizeThinkingEffort({ value: input.requested });
  if (requested !== 'default') return requested;
  const config = input.bus.ReadVal({
    from: input.from, plugin: 'resources', key: 'config', reason: '按模型能力缓存或静态配置选取默认思考档位',
  });
  const levels = 读取档位({ config, model: input.model });
  if (!levels) return input.fallback ?? 'default';
  return recordUtils.computeSecondHighestThinkingLevel({ levels }) || 'default';
}


// ======================================= 网页模型目录 =======================================
/** 供 GET /api/models 展示，目录只列配置中允许的模型。 */
export async function buildSanitizedModelCatalog({ config }: { config: ConfigSnapshot }) {
  const providers = Object.values(config.providers);
  await Promise.all(providers.map(probeProviderCapabilities));
  return providers.flatMap((provider) => {
    const names = new Set(provider.models.map((name) => name.trim()).filter(Boolean));
    return [...names].map((model) => {
      const id = provider.id + '/' + model;
      const levels = 读取档位({ config, model: id }) ?? [];
      return {
        id, provider: provider.id, model, api: provider.api, reasoningLevels: levels,
        defaultReasoningLevel: recordUtils.computeSecondHighestThinkingLevel({ levels }),
      };
    });
  });
}
