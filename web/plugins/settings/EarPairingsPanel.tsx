/**
 * 玄圭 AI「系统设置 → 渠道」玄圭随听 N 对 N 对接码管理面板（EarPairingsPanel）：
 * 1. 管理任意 N 个对接码（默认预置 `XG-LEON-01`），展示已收句数、24kbps 压缩录音占用与滚动配额上限；
 * 2. 支持一键复制完整对接串（`https://...#CODE`）贴进手机 APP，及一键触发 AI 扫描随听知识库提炼工作清单。
 * 挂载方：`web/plugins/settings/SettingsSections.tsx`（ChannelsSection）。
 */
import {
  CopyOutlined, DeleteOutlined, PlayCircleOutlined, PlusOutlined, SaveOutlined, SyncOutlined,
} from '@ant-design/icons';
import { App, Button, Input, InputNumber, Switch } from 'antd';
import * as react from 'react';
import * as api from '../../core/ApiClient.ts';
import * as utils from '../../utils/CommonUtils.ts';


// ======================================= 1. 模块常量与纯函数辅助 =======================================

const SAFE_EAR_CODE_RE = /^[A-Za-z0-9_-]{3,40}$/u;

function buildPairingString(code: string): string {
  if (typeof window === 'undefined') return code;
  const basePath = utils.resolveDeploymentRoot(window.location.pathname);
  return `${window.location.origin}${basePath}#${code}`;
}

function generateQuickCode(): string {
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `XG-${rand}`;
}


// ======================================= 2. 玄圭随听对接码管理主组件 =======================================

/** 渲染「系统设置 → 渠道」中的「玄圭随听 N 对 N 对接码」配置面板。 */
export function EarPairingsPanel(props: { readonly configRevision: number }): react.JSX.Element {
  const { message: antdMsg } = App.useApp();
  const [items, setItems] = react.useState<readonly api.EarPairingRuleItem[]>([]);
  const [audioBytes, setAudioBytes] = react.useState<Readonly<Record<string, number>>>({});
  const [scannerInterval, setScannerInterval] = react.useState<number | null>(null);
  const [dirty, setDirty] = react.useState(false);
  const [loading, setLoading] = react.useState(false);
  const [saving, setSaving] = react.useState(false);
  const [scanning, setScanning] = react.useState(false);
  const [draft, setDraft] = react.useState({ code: '', label: '', maxAudioMb: 300 });
  const mountedRef = react.useRef(true);
  const version = react.useRef({ read: 0, edit: 0, saving: false, loaded: false });

  react.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      version.current.read += 1;
    };
  }, []);

  const markDirty = (): void => {
    version.current.edit += 1;
    setDirty(true);
  };

  const loadPairings = react.useCallback(async (silent: boolean): Promise<void> => {
    if (version.current.saving) return;
    const seq = ++version.current.read;
    const edit = version.current.edit;
    if (!silent) setLoading(true);
    try {
      const res = await api.fetchEarPairings({ silent });
      if (!mountedRef.current || seq !== version.current.read || edit !== version.current.edit) return;
      if (!res.ok) throw new Error('读取随听对接码失败');
      version.current.loaded = true;
      setItems(res.items);
      setAudioBytes(res.audioBytesByCode);
      setScannerInterval(res.scannerJob?.enabled ? res.scannerJob.intervalMinutes : null);
      setDirty(false);
    } catch (err: unknown) {
      if (seq === version.current.read && !silent) {
        void antdMsg.error(utils.extractErrorMessage({ err, fallback: '读取随听对接码失败' }));
      }
    } finally {
      if (mountedRef.current && seq === version.current.read) setLoading(false);
    }
  }, [antdMsg]);

  react.useEffect(() => {
    if (!dirty) void loadPairings(version.current.loaded);
  }, [props.configRevision, dirty, loadPairings]);

  const patchItem = (idx: number, patch: Partial<api.EarPairingRuleItem>): void => {
    setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
    markDirty();
  };

  const handleAddDraft = (): void => {
    const code = (draft.code.trim() || generateQuickCode()).toUpperCase();
    if (!SAFE_EAR_CODE_RE.test(code)) {
      void antdMsg.warning('对接码仅允许 3~40 位字母、数字、下划线或短横线');
      return;
    }
    if (items.some((it) => it.code.toLowerCase() === code.toLowerCase())) {
      void antdMsg.warning('该对接码已存在，请换一个对接码');
      return;
    }
    const label = draft.label.trim() || code;
    const maxAudioMb = Math.max(10, Math.min(5000, Math.round(draft.maxAudioMb || 300)));
    setItems((prev) => [...prev, {
      code, label, enabled: true, acceptAudio: true, maxAudioMb,
      receivedTextCount: 0, lastSyncAt: null, rootDocId: '',
    }]);
    setDraft({ code: '', label: '', maxAudioMb: 300 });
    markDirty();
  };

  const handleSave = async (): Promise<void> => {
    if (version.current.saving || !dirty) return;
    version.current.saving = true;
    version.current.read += 1;
    const submittedEdit = version.current.edit;
    setLoading(false);
    setSaving(true);
    try {
      const res = await api.saveEarPairings(items);
      if (!mountedRef.current) return;
      if (!res.ok) throw new Error('保存随听对接码失败');
      if (submittedEdit !== version.current.edit) {
        void antdMsg.info('已保存提交时的配置，后续修改仍待保存');
        return;
      }
      setItems(res.items);
      setDirty(false);
      void antdMsg.success('随听对接码已保存生效');
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '保存随听对接码失败' }));
    } finally {
      version.current.saving = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleCopy = async (code: string): Promise<void> => {
    const copied = await utils.copyTextSafe({ text: buildPairingString(code) });
    if (!mountedRef.current) return;
    if (copied) void antdMsg.success('已复制完整对接串');
    else void antdMsg.warning('无法写入剪贴板，请允许浏览器访问剪贴板后重试');
  };

  const handleScanNow = async (): Promise<void> => {
    if (scanning) return;
    setScanning(true);
    try {
      await api.triggerEarChecklistScan();
      void antdMsg.success('已触发 AI 扫描「随听归档」知识库并提炼工作清单');
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '触发知识库扫描失败' }));
    } finally { if (mountedRef.current) setScanning(false); }
  };

  let scanHint = '可在「定时巡检」启停或点右侧立即扫描知识库提炼工作清单';
  if (scannerInterval !== null) {
    scanHint = `每 ${String(scannerInterval)} 分钟自动扫描「随听归档」知识库提炼工作清单（可在「定时巡检」调整间隔）`;
  }

  return (
    <section className="jb-set-section" aria-label="玄圭随听 N 对 N 对接码">
      <div className="jb-set-section__head">
        <div>
          <h2 className="jb-set-section__title">玄圭随听 · 对接码管理（N 对 N 归档知识库）</h2>
          <p className="jb-set-section__hint">{scanHint}</p>
        </div>
        <div className="jb-set-section__extra jb-share-head-actions">
          <Button size="small" icon={<SyncOutlined />} loading={loading} disabled={saving || dirty}
            onClick={() => void loadPairings(false)}>
            刷新
          </Button>
          <Button size="small" icon={<PlayCircleOutlined />} loading={scanning} onClick={() => void handleScanNow()}>
            立即扫描清单
          </Button>
          <Button size="small" type="primary" icon={<SaveOutlined />} loading={saving} disabled={!dirty}
            onClick={() => void handleSave()}>保存对接码</Button>
        </div>
      </div>

      <div className="jb-set-group">
        {items.length === 0 && (
          <div className="jb-set-empty">暂无对接码，请在下方新增后保存。</div>
        )}
        {items.map((item, idx) => {
          const usedMb = ((audioBytes[item.code] ?? 0) / (1024 * 1024)).toFixed(2);
          return (
            <div key={item.code} className="jb-set-row jb-share-item-row">
              <div className="jb-share-item-main">
                <div className="jb-share-item-top">
                  <code className="jb-mono-pill" data-sensitive="true">{item.code}</code>
                  <Input size="small" className="jb-share-input-name" value={item.label}
                    data-sensitive="true" placeholder="设备或场景名"
                    onChange={(ev) => patchItem(idx, { label: ev.target.value })} />
                  <span className="jb-set-row__desc">
                    已收 {String(item.receivedTextCount)} 句 · 录音 {usedMb} / {String(item.maxAudioMb)} MB
                  </span>
                </div>
                <div className="jb-share-item-bottom">
                  <div className="jb-share-toggles">
                    <label className="jb-share-toggle-item">
                      <Switch size="small" checked={item.enabled}
                        onChange={(enabled) => patchItem(idx, { enabled })} />
                      <span>启用</span>
                    </label>
                    <label className="jb-share-toggle-item">
                      <Switch size="small" checked={item.acceptAudio}
                        onChange={(acceptAudio) => patchItem(idx, { acceptAudio })} />
                      <span>收压缩录音(.m4a)</span>
                    </label>
                    <label className="jb-share-toggle-item">
                      <span>配额MB</span>
                      <InputNumber size="small" min={10} max={5000} value={item.maxAudioMb}
                        onChange={(v) => { if (typeof v === 'number') patchItem(idx, { maxAudioMb: v }); }} />
                    </label>
                  </div>
                  <div className="jb-share-item-actions">
                    <Button size="small" icon={<CopyOutlined />} onClick={() => void handleCopy(item.code)}>
                      复制对接串
                    </Button>
                    <Button size="small" danger icon={<DeleteOutlined />}
                      onClick={() => { setItems((p) => p.filter((_, i) => i !== idx)); markDirty(); }}>
                      移除
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          );
        })}

        <div className="jb-set-row jb-set-row--footer jb-share-add-row">
          <div className="jb-share-add-fields">
            <Input size="small" className="jb-share-add-id jb-mono-text" value={draft.code} data-sensitive="true"
              placeholder="对接码（留空自动生成）"
              onChange={(ev) => setDraft((p) => ({ ...p, code: ev.target.value }))} />
            <Input size="small" className="jb-share-add-name" value={draft.label}
              data-sensitive="true" placeholder="设备/场景名（如 会议备机）"
              onPressEnter={(ev) => { if (!ev.nativeEvent.isComposing) handleAddDraft(); }}
              onChange={(ev) => setDraft((p) => ({ ...p, label: ev.target.value }))} />
          </div>
          <Button size="small" icon={<PlusOutlined />} onClick={handleAddDraft}>新增对接码</Button>
        </div>
      </div>
    </section>
  );
}
