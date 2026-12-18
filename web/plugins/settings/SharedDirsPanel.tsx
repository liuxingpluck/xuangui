/**
 * 积木 AI「系统设置 → 存储」局域网开放目录 API 可视化管理面板（SharedDirsPanel）：
 * 1. 管理 `config.yaml` 中 `shared_dirs`（局域网免令牌开关 + 多条开放目录的 ID / 名称 / 路径 / R-W-D 权限）；
 * 2. 支持行内实时切换启用/只读/写入/删除权限、一键复制局域网 API 地址、新增目录与移除条目；
 * 3. 点击「保存开放目录」调用 `PUT ./api/settings/shares` 原子落盘并立即热重载生效。
 * 挂载方：`web/plugins/settings/SettingsSections.tsx`（StorageSection）。
 */
import { CopyOutlined, DeleteOutlined, PlusOutlined, SaveOutlined, SyncOutlined } from '@ant-design/icons';
import { App, Button, Input, Switch } from 'antd';
import * as react from 'react';
import * as api from '../../core/ApiClient.ts';
import * as logger from '../../core/Logger.ts';
import * as utils from '../../utils/CommonUtils.ts';


// ======================================= 1. 模块常量与纯函数辅助 =======================================

const SAFE_SHARE_ID_RE = /^[A-Za-z0-9_-]{1,48}$/u;
const PERM_TOGGLES: ReadonlyArray<{ readonly key: 'enabled' | 'read' | 'write' | 'delete'; readonly label: string }> = [
  { key: 'enabled', label: '启用' }, { key: 'read', label: '只读(Read)' },
  { key: 'write', label: '允许写入(Write)' }, { key: 'delete', label: '允许删除(Delete)' },
];

function buildShareListUrl(shareId: string): string {
  const path = logger.resolveApiRequestPath(`/api/shares/${encodeURIComponent(shareId)}/list`);
  if (typeof window === 'undefined' || !/^https?:$/iu.test(window.location.protocol)) return path;
  return new URL(path, window.location.origin).href;
}

function SharePermSwitches(props: {
  readonly item: api.SharedDirItem; readonly onPatch: (patch: Partial<api.SharedDirItem>) => void;
}): react.JSX.Element {
  return (
    <div className="jb-share-toggles">
      {PERM_TOGGLES.map((tg) => (
        <label key={tg.key} className="jb-share-toggle-item">
          <Switch size="small" checked={props.item[tg.key]} onChange={(v) => props.onPatch({ [tg.key]: v })} />
          <span>{tg.label}</span>
        </label>
      ))}
    </div>
  );
}


// ======================================= 2. 局域网开放目录管理主组件 =======================================

/** 渲染「系统设置 → 存储」中的「局域网开放目录 API」可视化配置区块。 */
export function SharedDirsPanel(props: { readonly configRevision: number }): react.JSX.Element {
  const { message: antdMsg } = App.useApp();
  const [lanNoToken, setLanNoToken] = react.useState(true);
  const [items, setItems] = react.useState<readonly api.SharedDirItem[]>([]);
  const [dirty, setDirty] = react.useState(false);
  const [loading, setLoading] = react.useState(false);
  const [saving, setSaving] = react.useState(false);
  const [draft, setDraft] = react.useState({ id: '', name: '', path: '' });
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

  const loadShares = react.useCallback(async (silent: boolean): Promise<void> => {
    if (version.current.saving) return;
    const seq = ++version.current.read;
    const edit = version.current.edit;
    if (!silent) setLoading(true);
    try {
      const data = await api.fetchSharedDirsSettings({ silent });
      if (!mountedRef.current || seq !== version.current.read || edit !== version.current.edit) return;
      version.current.loaded = true;
      setLanNoToken(data.lanNoToken);
      setItems(data.items);
      setDirty(false);
    } catch (err: unknown) {
      if (seq === version.current.read && !silent) {
        void antdMsg.error(utils.extractErrorMessage({ err, fallback: '读取开放目录配置失败' }));
      }
    } finally {
      if (mountedRef.current && seq === version.current.read) setLoading(false);
    }
  }, [antdMsg]);

  react.useEffect(() => {
    if (!dirty) void loadShares(version.current.loaded);
  }, [props.configRevision, dirty, loadShares]);

  const patchItem = (idx: number, patch: Partial<api.SharedDirItem>): void => {
    setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
    markDirty();
  };
  const removeItem = (idx: number): void => {
    setItems((prev) => prev.filter((_, i) => i !== idx));
    markDirty();
  };

  const handleAddDraft = (): void => {
    const id = draft.id.trim();
    const dirPath = draft.path.trim();
    const name = draft.name.trim() || id;
    if (!SAFE_SHARE_ID_RE.test(id)) {
      void antdMsg.warning('目录 ID 仅允许 1~48 位字母、数字、下划线或短横线');
      return;
    }
    if (items.some((it) => it.id === id)) { void antdMsg.warning(`开放目录 ID 已存在：${id}`); return; }
    if (!dirPath) { void antdMsg.warning('请填写本机目录绝对路径'); return; }
    setItems((prev) => [...prev, { id, name, path: dirPath, enabled: true, read: true, write: false, delete: false }]);
    setDraft({ id: '', name: '', path: '' });
    markDirty();
  };

  const handleCopyApiUrl = async (shareId: string): Promise<void> => {
    const targetUrl = buildShareListUrl(shareId);
    try { await navigator.clipboard.writeText(targetUrl); void antdMsg.success(`已复制 API 地址：${targetUrl}`); }
    catch { void antdMsg.info(`API 地址：${targetUrl}`); }
  };

  const handleSave = async (): Promise<void> => {
    if (version.current.saving || !dirty) return;
    version.current.saving = true;
    version.current.read += 1;
    const submittedEdit = version.current.edit;
    setLoading(false);
    setSaving(true);
    try {
      const saved = await api.saveSharedDirsSettings({ lanNoToken, items });
      if (!mountedRef.current) return;
      if (submittedEdit !== version.current.edit) {
        void antdMsg.info('已保存提交时的配置，后续修改仍待保存');
        return;
      }
      setLanNoToken(saved.lanNoToken);
      setItems(saved.items);
      setDirty(false);
      void antdMsg.success('开放目录配置已保存并热重载生效');
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '保存开放目录配置失败' }));
    } finally {
      version.current.saving = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <section className="jb-set-section" aria-label="局域网开放目录 API">
      <div className="jb-set-section__head">
        <div>
          <h2 className="jb-set-section__title">局域网开放目录 API（供算力机 / 外部 AI 读写）</h2>
          <p className="jb-set-section__hint">
            将本机受控目录原生通过 <code className="jb-inline-code">/api/shares/:id/*</code>
            开放给局域网算力机与外部 AI，支持千兆流式读写与严格路径边界防护
          </p>
        </div>
        <div className="jb-set-section__extra jb-share-head-actions">
          <Button size="small" icon={<SyncOutlined />} loading={loading} disabled={saving || dirty}
            onClick={() => void loadShares(false)}>
            刷新
          </Button>
          <Button size="small" type="primary" icon={<SaveOutlined />} loading={saving} disabled={!dirty}
            onClick={() => void handleSave()}>保存开放目录</Button>
        </div>
      </div>

      <div className="jb-set-group">
        <div className="jb-set-row">
          <div className="jb-set-row__info">
            <div className="jb-set-row__title">局域网免令牌直连</div>
            <div className="jb-set-row__desc">
              开启后放行同局域网私网 IP（127.x / 10.x / 172.16~31.x / 192.168.x）免 Bearer Token 直连读写；公网访问始终要求令牌鉴权
            </div>
          </div>
          <div className="jb-set-row__control">
            <Switch checked={lanNoToken} onChange={(checked) => { setLanNoToken(checked); markDirty(); }} />
          </div>
        </div>

        {items.length === 0 && (
          <div className="jb-set-empty">尚未配置任何开放目录，请在下方新增目录后点击「保存开放目录」生效。</div>
        )}

        {items.map((item, idx) => (
          <div key={item.id} className="jb-set-row jb-share-item-row">
            <div className="jb-share-item-main">
              <div className="jb-share-item-top">
                <code className="jb-mono-pill">{item.id}</code>
                <Input size="small" className="jb-share-input-name" value={item.name} placeholder="目录展示名称"
                  onChange={(ev) => patchItem(idx, { name: ev.target.value })} />
                <Input size="small" className="jb-share-input-path jb-mono-text" value={item.path}
                  placeholder="本机目录绝对路径" onChange={(ev) => patchItem(idx, { path: ev.target.value })} />
              </div>
              <div className="jb-share-item-bottom">
                <SharePermSwitches item={item} onPatch={(patch) => patchItem(idx, patch)} />
                <div className="jb-share-item-actions">
                  <Button size="small" icon={<CopyOutlined />} onClick={() => void handleCopyApiUrl(item.id)}>
                    复制 API
                  </Button>
                  <Button size="small" danger icon={<DeleteOutlined />} onClick={() => removeItem(idx)}>移除</Button>
                </div>
              </div>
            </div>
          </div>
        ))}

        <div className="jb-set-row jb-set-row--footer jb-share-add-row">
          <div className="jb-share-add-fields">
            <Input size="small" className="jb-share-add-id jb-mono-text" value={draft.id}
              placeholder="ID（如 aidata）" onChange={(ev) => setDraft((p) => ({ ...p, id: ev.target.value }))} />
            <Input size="small" className="jb-share-add-name" value={draft.name} placeholder="展示名称（如 数据总库）"
              onChange={(ev) => setDraft((p) => ({ ...p, name: ev.target.value }))} />
            <Input size="small" className="jb-share-add-path jb-mono-text" value={draft.path}
              placeholder="本机目录绝对路径" onPressEnter={(ev) => { if (!ev.nativeEvent.isComposing) handleAddDraft(); }}
              onChange={(ev) => setDraft((p) => ({ ...p, path: ev.target.value }))} />
          </div>
          <Button size="small" icon={<PlusOutlined />} onClick={handleAddDraft}>新增目录</Button>
        </div>
      </div>
    </section>
  );
}
