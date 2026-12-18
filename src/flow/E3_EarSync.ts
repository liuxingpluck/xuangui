/** E3 · 随听配置、归档、知识库同步和定时提炼。读取设置不创建任务。 */
import * as path from 'node:path';
import type { Bus } from '../Bus.ts';
import type { ScheduledJob } from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as httpCore from '../plugins/ch_web_api/HttpCore.ts';
import {
  type EarPairingRule, SCANNER_PROMPT, 合并随听归档,
  SAFE_CODE_RE, DEFAULT_AUDIO_MB, writeJsonAtomic,
  loadPairings, listAudioFiles, pruneAudioOverQuota, syncDayToKnowledgeBase, matchEnabledPairing,
} from '../plugins/ch_web_api/EarArchive.ts';


// ======================================= 定时提炼 =======================================
const SCANNER_JOB_NAME = '随听知识库自动提炼清单';
/** 复用既有 `scheduler` 插件自动确保「随听知识库自动提炼清单」定时任务在线。 */
function findScanner(bus: Bus, create: boolean): ScheduledJob | undefined {
  if (!httpCore.isPluginOnline({ bus, pluginName: 'scheduler', reason: '检查随听清单定时扫描前确认 scheduler 在线' })) {
    return undefined;
  }
  try {
    const listed = bus.CallFn({
      from: 'ch_web_api', plugin: 'scheduler', fn: 'listJobs', args: [{}],
      reason: '查询是否已登记随听知识库自动提炼清单定时任务',
    });
    const hit = listed.jobs.find((j) => j.name === SCANNER_JOB_NAME);
    if (hit !== undefined || !create) return hit;
    const cfg = httpCore.readConfig(bus, '创建随听定时任务前读取默认机器人');
    const botId = cfg.bots[0]?.id || 'assistant';
    return bus.CallFn({
      from: 'ch_web_api', plugin: 'scheduler', fn: 'createJob',
      args: [{ name: SCANNER_JOB_NAME, intervalMinutes: 30, prompt: SCANNER_PROMPT, botId, enabled: true }],
      reason: '首次接入随听对接码时自动登记 30 分钟知识库提炼工作清单定时任务',
    });
  } catch {
    return undefined;
  }
}


/** 管理同一服务实例的写入次序，失败不会阻塞下一批。建议英文 createEarSync。 */
export function 创建随听同步(bus: Bus) {
  // 所有对接码共享 pairings.json。读取、合并、写回必须串行完成。
  let writes = Promise.resolve();
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = writes.then(task);
    writes = result.then(() => undefined, () => undefined);
    return result;
  }


  async function readSettings(rootDir: string) {
    const items = await loadPairings(rootDir);
    const audioBytesByCode: Record<string, number> = {};
    for (const it of items) {
      const files = await listAudioFiles(path.join(rootDir, 'audio', it.code));
      audioBytesByCode[it.code] = files.reduce((acc, f) => acc + f.size, 0);
    }
    return { ok: true, items, audioBytesByCode, scannerJob: findScanner(bus, false) ?? null };
  }


  function saveSettings({ rootDir, items }: { rootDir: string; items: unknown[] }) {
    return enqueue(async () => {
      const prevList = await loadPairings(rootDir);
      const prevMap = new Map(prevList.map((p) => [p.code, p]));
      const next: EarPairingRule[] = [];
      const seen = new Set<string>();
      for (const raw of items) {
        const rec = recordUtils.toPlainObject(raw);
        const code = recordUtils.readStringField({ record: rec, keys: ['code'] });
        if (!SAFE_CODE_RE.test(code) || seen.has(code)) continue;
        seen.add(code);
        const prev = prevMap.get(code);
        const mb = Number(rec.maxAudioMb ?? prev?.maxAudioMb ?? DEFAULT_AUDIO_MB);
        let maxAudioMb = DEFAULT_AUDIO_MB;
        if (Number.isFinite(mb)) maxAudioMb = Math.max(10, Math.min(5000, Math.round(mb)));
        const enabled = prev?.enabled ?? true;
        const acceptAudio = prev?.acceptAudio ?? true;
        next.push({
          code,
          label: recordUtils.readStringField({ record: rec, keys: ['label'] }) || prev?.label || code,
          enabled: typeof rec.enabled === 'boolean' ? rec.enabled : enabled,
          acceptAudio: typeof rec.acceptAudio === 'boolean' ? rec.acceptAudio : acceptAudio,
          maxAudioMb,
          receivedTextCount: prev?.receivedTextCount ?? 0,
          lastSyncAt: prev?.lastSyncAt ?? null,
          rootDocId: prev?.rootDocId ?? '',
        });
      }
      await writeJsonAtomic(path.join(rootDir, 'pairings.json'), next);
      const scannerJob = findScanner(bus, next.some((rule) => rule.enabled)) ?? null;
      return { ok: true, items: next, scannerJob };
    });
  }


  function scanNow() {
    const job = findScanner(bus, true);
    if (!job) return;
    const triggered = bus.CallFn({
      from: 'ch_web_api', plugin: 'scheduler', fn: 'triggerJobNow', args: [job.id],
      reason: '手动触发 AI 扫描随听归档知识库并提炼工作清单',
    });
    return { ok: true, jobId: job.id, sessionId: triggered.sessionId ?? '' };
  }


  function ingest(input: { rootDir: string; rawCode: string; body: Record<string, unknown> }) {
    return enqueue(async () => {
      const { rootDir, rawCode, body } = input;
      const pairings = await loadPairings(rootDir);
      const matched = matchEnabledPairing(pairings, rawCode);
      if (!matched) return;

      const { index, rule } = matched;
      const merged = await 合并随听归档({ rootDir, rule, body });
      const { touchedDays, acceptedTranscripts, acceptedSummaries, audioSaved } = merged;
      const pairingPath = path.join(rootDir, 'pairings.json');
      const saveRoot = async (id: string): Promise<void> => {
        pairings[index] = { ...rule, rootDocId: id };
        await writeJsonAtomic(pairingPath, pairings);
      };
      let rootDocId = rule.rootDocId;
      for (const [day, bucket] of touchedDays.entries()) {
        await writeJsonAtomic(path.join(rootDir, 'days', rule.code, `${day}.json`), bucket);
        rootDocId = await syncDayToKnowledgeBase({ bus, pairing: { ...rule, rootDocId }, day, bucket, saveRoot });
      }
      if (audioSaved > 0) await pruneAudioOverQuota(path.join(rootDir, 'audio', rule.code), rule.maxAudioMb);

      pairings[index] = {
        ...rule,
        receivedTextCount: rule.receivedTextCount + acceptedTranscripts,
        lastSyncAt: Date.now(),
        rootDocId,
      };
      await writeJsonAtomic(pairingPath, pairings);
      if (touchedDays.size > 0) findScanner(bus, true);
      return { ok: true, acceptedTranscripts, acceptedSummaries, audioSaved, rootDocId };
    });
  }


  return { readSettings, saveSettings, scanNow, ingest };
}
