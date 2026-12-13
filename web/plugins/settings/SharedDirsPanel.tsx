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
import * as utils from '../../utils/CommonUtils.ts';

//==========================================================
//  1. 模块常量与纯函数辅助
//==========================================================

/** 合法开放目录标识校验正则（1~48 位字母、数字、下划线或短横线）。 */
const SAFE_SHARE_ID_RE = /^[A-Za-z0-9_-]{1,48}$/u;

/** 构造可供外部算力机直接测试的开放目录列举 API 完整地址。 */
function buildShareListUrl(shareId: string): string {
  const origin = typeof window !== 'undefined' && window.location.origin ? window.location.origin : '';
  return `${origin}/api/shares/${encodeURIComponent(shareId)}/list`;
}

/** 渲染单个开放目录权限开关组（启用 / 只读 / 写入 / 删除）。 */
function SharePermSwitches(props: {
  readonly item: api.SharedDirItem;                                   /** 当前开放目录配置项 */
  readonly onPatch: (patch: Partial<api.SharedDirItem>) => void;      /** 局部字段更新回调 */
}): react.JSX.Element {
  const { item, onPatch } = props;
  const toggles: ReadonlyArray<{
    readonly key: 'enabled' | 'read' | 'write' | 'delete';            /** 权限字段键名 */
    readonly label: string;                                           /** 中文开关标签 */
  }> = [
    { key: 'enabled', label: '启用' },
    { key: 'read', label: '只读(Read)' },
    { key: 'write', label: '允许写入(Write)' },
    { key: 'delete', label: '允许删除(Delete)' },
  ];
  return (
    <div className="jb-share-toggles">
      {toggles.map((tg) => (
        <label key={tg.key} className="jb-share-toggle-item">
          <Switch size="small" checked={item[tg.key]} onChange={(checked) => onPatch({ [tg.key]: checked })} />
          <span>{tg.label}</span>
        </label>
      ))}
    </div>
  );
}

//==========================================================
//  2. 局域网开放目录管理主组件
//==========================================================

/**
 * 渲染「系统设置 → 存储」中的「局域网开放目录 API」可视化配置区块。
 * 挂载方：`web/plugins/settings/SettingsSections.tsx`。
 */
export function SharedDirsPanel(props: {
  readonly configRevision: number;                                    /** 配置版本号（外部变更时触发同步） */
}): react.JSX.Element {
  const { message: antdMsg } = App.useApp();
  const [lanNoToken, setLanNoToken] = react.useState(true);
  const [items, setItems] = react.useState<readonly api.SharedDirItem[]>([]);
  const [dirty, setDirty] = react.useState(false);
  const [loading, setLoading] = react.useState(false);
  const [saving, setSaving] = react.useState(false);
  const [draft, setDraft] = react.useState({ id: '', name: '', path: '' });
  const mountedRef = react.useRef(true);

  react.useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);


  // 1. 拉取当前服务端开放目录配置（首次挂载及配置热重载且未脏改时自动同步）
  const loadShares = react.useCallback(async (silent: boolean): Promise<void> => {
    if (!silent) setLoading(true);
    try {
      const data = await api.fetchSharedDirsSettings({ silent });
      if (!mountedRef.current) return;
      setLanNoToken(data.lanNoToken);
      setItems(data.items);
      setDirty(false);
    } catch (err: unknown) {
      if (!silent) void antdMsg.error(utils.extractErrorMessage({ err, fallback: '读取开放目录配置失败' }));
    } finally {
      if (mountedRef.current && !silent) setLoading(false);
    }
  }, [antdMsg]);

  react.useEffect(() => { void loadShares(false); }, [loadShares]);
  react.useEffect(() => {
    if (!dirty && props.configRevision > 0) void loadShares(true);
  }, [props.configRevision, dirty, loadShares]);


  // 2. 条目局部编辑、新增、删除、复制 API 与原子保存回调
  const patchItem = (idx: number, patch: Partial<api.SharedDirItem>): void => {
    setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
    setDirty(true);
  };

  const removeItem = (idx: number): void => {
    setItems((prev) => prev.filter((_, i) => i !== idx));
    setDirty(true);
  };

  const handleAddDraft = (): void => {
    const id = draft.id.trim();
    const dirPath = draft.path.trim();
    const name = draft.name.trim() || id;
    if (!SAFE_SHARE_ID_RE.test(id)) {
      void antdMsg.warning('目录 ID 仅允许 1~48 位字母、数字、下划线或短横线');
      return;
    }
    if (items.some((it) => it.id === id)) {
      void antdMsg.warning(`开放目录 ID 已存在：${id}`);
      return;
    }
    if (dirPath.length === 0) {
      void antdMsg.warning('请填写本机目录绝对路径');
      return;
    }
    setItems((prev) => [...prev, { id, name, path: dirPath, enabled: true, read: true, write: false, delete: false }]);
    setDraft({ id: '', name: '', path: '' });
    setDirty(true);
  };

  const handleCopyApiUrl = async (shareId: string): Promise<void> => {
    const targetUrl = buildShareListUrl(shareId);
    try {
      await navigator.clipboard.writeText(targetUrl);
      void antdMsg.success(`已复制 API 地址：${targetUrl}`);
    } catch {
      void antdMsg.info(`API 地址：${targetUrl}`);
    }
  };

  const handleSave = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    try {
      const saved = await api.saveSharedDirsSettings({ lanNoToken, items });
      if (!mountedRef.current) return;
      setLanNoToken(saved.lanNoToken);
      setItems(saved.items);
      setDirty(false);
      void antdMsg.success('开放目录配置已保存并热重载生效');
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '保存开放目录配置失败' }));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };


  // 3. 渲染局域网开放目录配置主卡片、目录清单与一键新增表单
  return (
    <section className="jb-set-section" aria-label="局域网开放目录 API">
      <div className="jb-set-section__head">
        <div>
          <h2 className="jb-set-section__title">局域网开放目录 API（供算力机 / 外部 AI 读写）</h2>
          <p className="jb-set-section__hint">
            将本机受控目录原生通过 <code className="jb-inline-code">/api/shares/:id/*</code> 开放给局域网算力机与外部 AI，支持千兆流式读写与严格路径边界防护
          </p>
        </div>
        <div className="jb-set-section__extra jb-share-head-actions">
          <Button size="small" icon={<SyncOutlined />} loading={loading} onClick={() => void loadShares(false)}>
            刷新
          </Button>
          <Button size="small" type="primary" icon={<SaveOutlined />} loading={saving} disabled={!dirty}
            onClick={() => void handleSave()}>
            保存开放目录
          </Button>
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
            <Switch checked={lanNoToken} onChange={(checked) => { setLanNoToken(checked); setDirty(true); }} />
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
                  <Button size="small" danger icon={<DeleteOutlined />} onClick={() => removeItem(idx)}>
                    移除
                  </Button>
                </div>
              </div>
            </div>
          </div>
        ))}

        <div className="jb-set-row jb-set-row--footer jb-share-add-row">
          <div className="jb-share-add-fields">
            <Input size="small" className="jb-share-add-id jb-mono-text" value={draft.id}
              placeholder="ID（如 aidata）" onChange={(ev) => setDraft((p) => ({ ...p, id: ev.target.value }))} />
            <Input size="small" className="jb-share-add-name" value={draft.name}
              placeholder="展示名称（如 数据总库）"
              onChange={(ev) => setDraft((p) => ({ ...p, name: ev.target.value }))} />
            <Input size="small" className="jb-share-add-path jb-mono-text" value={draft.path}
              placeholder="本机目录绝对路径"
              onPressEnter={handleAddDraft}
              onChange={(ev) => setDraft((p) => ({ ...p, path: ev.target.value }))} />
          </div>
          <Button size="small" icon={<PlusOutlined />} onClick={handleAddDraft}>新增目录</Button>
        </div>
      </div>
    </section>
  );
}
