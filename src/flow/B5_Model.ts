/** B5 · 主请求与摘要共用备用链和冷却池。 */
import { classifyModelError } from '../plugins/model-runner/ModelError.ts';
import type { Bus } from '../Bus.ts';
import type { ResolvedModelTarget } from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';


/** 上游触发配额耗尽或鉴权失败后的自动冷却时长（毫秒，15 分钟）。 */
const FAILOVER_COOLDOWN_MS = 15 * 60_000;


// ======================================= 模型选择与故障切换 =======================================
/** 每个应用独立保存冷却时间。传输层重试由具体供应商处理。 */
export class ModelFlow {
  private readonly cooldownUntil = new Map<string, number>();


  /** 每个运行实例使用自己的插件总线。 */
  constructor(private readonly bus: Bus) {}


  /** 解析并校验目标模型对应的上游供应商与纯模型名。 */
  private resolveAndValidateModel(fullModel: string): ResolvedModelTarget {
    const target = this.bus.CallFn({
      from: 'model-runner', plugin: 'resources', fn: 'resolveModel', args: [fullModel],
      reason: '按 provider/model 解析上游供应商配置与纯模型名',
    });
    if (target === undefined) {
      throw new Error(`在 config.yaml 的 providers 中找不到模型对应的供应商：${fullModel}`);
    }
    const isAgyApi = target.provider.api === 'agy-cli' || target.provider.api === 'agy-acp';
    if (!isAgyApi && target.provider.baseUrl.length === 0) {
      throw new Error(`供应商 ${target.provider.id} 缺少 base_url 配置`);
    }
    return target;
  }


  /** 计算故障转移冷却键：agy-acp / agy-cli 按账号供应商粒度冷却，聚合网关按完整模型粒度冷却。 */
  private getCooldownKey(target: ResolvedModelTarget): string {
    const isAgyApi = target.provider.api === 'agy-cli' || target.provider.api === 'agy-acp';
    return isAgyApi ? target.provider.id : target.fullModel;
  }


  /** 解析首选模型及其供应商声明的 `fallback_providers` / `fallback_models` 候选链，并按冷却池健康度稳定排序。 */
  private buildFailoverCandidates(primaryTarget: ResolvedModelTarget): ResolvedModelTarget[] {
    const candidates = new Map([[primaryTarget.fullModel, primaryTarget]]);
    const cfg = this.bus.ReadVal({
      from: 'model-runner', plugin: 'resources', key: 'config',
      reason: '读取供应商备用账号与备用模型链配置',
    });
    const { id } = primaryTarget.provider;
    const providers = recordUtils.toPlainObject(cfg.raw.providers);
    const raw = recordUtils.toPlainObject(providers[id]);
    const refs = recordUtils.readStringList(raw.fallback_providers).map((key) => key + '/' + primaryTarget.modelId);
    refs.push(...recordUtils.readStringList(raw.fallback_models));


    // 短模型名先按原值解析，失败后再试同供应商的完整名称。保留配置顺序。
    for (const name of refs) {
      const choices = name.startsWith(id + '/') ? [name] : [name, id + '/' + name];
      for (const ref of choices) {
        let target: ResolvedModelTarget;
        try { target = this.resolveAndValidateModel(ref); } catch { continue; }
        if (!candidates.has(target.fullModel)) candidates.set(target.fullModel, target);
        break;
      }
    }
    const now = Date.now();
    for (const [key, until] of this.cooldownUntil) {
      if (until <= now) this.cooldownUntil.delete(key);
    }
    const cooling = (t: ResolvedModelTarget) => Number((this.cooldownUntil.get(this.getCooldownKey(t)) ?? 0) > now);
    return [...candidates.values()].sort((a, b) => cooling(a) - cooling(b));
  }


  // ======================================= 按健康状态依次尝试备用模型 =======================================
  /** 按健康候选链顺序执行上游模型调用，故障时自动写入冷却池并无感切流至下一个备用账号或模型。 */
  async executeWithFailover<T>(input: {
    readonly model: string;                                                /** 首选解析目标 */
    readonly signal: AbortSignal;                                          /** 本轮请求中止信号 */
    readonly runCandidate: (target: ResolvedModelTarget) => Promise<T>;    /** 单个候选执行器 */
  }): Promise<T> {
    const primary = this.resolveAndValidateModel(input.model);
    const candidates = this.buildFailoverCandidates(primary);
    for (const [idx, candidate] of candidates.entries()) {
      input.signal.throwIfAborted();
      const coolKey = this.getCooldownKey(candidate);
      const observedUntil = this.cooldownUntil.get(coolKey);
      try {
        const result = await input.runCandidate(candidate);
        if (this.cooldownUntil.get(coolKey) === observedUntil) this.cooldownUntil.delete(coolKey);
        if (candidate.fullModel !== primary.fullModel) {
          console.warn(
            `[model-runner] 上游故障自动切流成功：${primary.fullModel} -> ${candidate.fullModel}`,
          );
        }
        return result;
      } catch (err: unknown) {
        const message = recordUtils.getErrorMessage(err);
        const kind = classifyModelError(message);
        if (input.signal.aborted || kind === 'invalid') throw err;
        if (kind === 'cooldown') this.cooldownUntil.set(coolKey, Date.now() + FAILOVER_COOLDOWN_MS);
        if (idx + 1 === candidates.length) throw err;
        console.warn(
          `[model-runner] 候选 ${candidate.fullModel} 调用失败，尝试备用切流：${message.slice(0, 160)}`,
        );
      }
    }
    throw new Error('未找到可用模型');
  }
}
