/**
 * 玄圭 AI 软件分发下载中心视图（DownloadsView）：
 * 1. 拉取公开接口 `GET ./api/releases/manifest`（无需 Bearer 令牌），兼容公网直链 ?nav=downloads 免登录访问；
 * 2. 固定呈现三大官方槽位（玄圭 AI Windows 版、玄圭 AI macOS 版敬请期待槽位、玄圭随身听 Android APK）并兼容清单扩展条目；
 * 3. 展示版本号、文件体积、发布时间、SHA-256 一键复制校验与免鉴权流式一键下载按钮。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as logger from '../../core/Logger.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import * as commonUtils from '../../utils/CommonUtils.ts';


// ======================================= 1. 清单契约、默认三端槽位与数据合并 =======================================

interface ReleaseAppItem {
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly arch: string;
  readonly version: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly changelog: string;
  readonly releasedAt: string;
  readonly available: boolean;
  readonly downloadUrl: string;
}

interface ReleaseSlotSpec {
  readonly slotKey: 'windows' | 'macos' | 'android';
  readonly fallbackName: string;
  readonly fallbackArch: string;
  readonly fallbackDesc: string;
}

const DEFAULT_SLOTS: readonly ReleaseSlotSpec[] = [
  {
    slotKey: 'windows',
    fallbackName: '玄圭 AI Windows 版',
    fallbackArch: 'Windows 10 / 11 · x64',
    fallbackDesc: '原生桌面工作台与后台服务一键安装，支持多渠道对话、聚焦画布与离线语音。',
  },
  {
    slotKey: 'macos',
    fallbackName: '玄圭 AI macOS 版',
    fallbackArch: 'Apple Silicon / Intel',
    fallbackDesc: 'macOS 原生桌面客户端正在打磨中，敬请期待后续公开发布。',
  },
  {
    slotKey: 'android',
    fallbackName: '玄圭随身听 Android APK',
    fallbackArch: 'Android 8.0+ · APK',
    fallbackDesc: '随身语音记录、离线压缩同步与移动端随时对话助手，扫码或直接下载安装。',
  },
];

/** 先识别明确的平台名，再从包名和独立的 ID 片段推断。 */
function normalizePlatform(input: { platform: string; filename: string; id: string }): string {
  const aliases: Readonly<Record<string, string>> = {
    win: 'windows', win32: 'windows', win64: 'windows', windows: 'windows',
    mac: 'macos', darwin: 'macos', macos: 'macos', osx: 'macos', android: 'android',
  };
  const platform = input.platform.toLowerCase();
  if (Object.hasOwn(aliases, platform)) return aliases[platform]!;
  if (/\.(exe|msi)$/iu.test(input.filename)) return 'windows';
  if (/\.(dmg|pkg)$/iu.test(input.filename)) return 'macos';
  if (/\.apk$/iu.test(input.filename)) return 'android';
  for (const part of input.id.toLowerCase().split(/[^a-z0-9]+/u)) {
    if (Object.hasOwn(aliases, part)) return aliases[part]!;
    if (part === 'ear') return 'android';
  }
  return platform;
}


/** 清单可给相对路径或完整 HTTP(S) 下载地址，其他协议与不完整地址均不可点击。 */
function resolveDownloadUrl(raw: string): string {
  if (!raw || /^(?:[?#]|\/\/)|\\/u.test(raw)) return '';
  const path = logger.resolveApiRequestPath(raw);
  try {
    const url = new URL(path, window.location.href);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
    return path;
  } catch {
    return '';
  }
}


function asStr(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function extractRawAppsList(rawApps: unknown): readonly Record<string, unknown>[] {
  if (Array.isArray(rawApps)) {
    return rawApps.filter((e): e is Record<string, unknown> => e !== null && typeof e === 'object');
  }
  if (rawApps !== null && typeof rawApps === 'object') {
    return Object.values(rawApps as Record<string, unknown>)
      .filter((e): e is Record<string, unknown> => e !== null && typeof e === 'object');
  }
  return [];
}

function parseManifestApps(rawJson: unknown): { readonly updatedAt: string; readonly apps: readonly ReleaseAppItem[] } {
  if (rawJson === null || typeof rawJson !== 'object') return { updatedAt: '', apps: [] };
  const rec = rawJson as Record<string, unknown>;
  const updatedAt = asStr(rec.updatedAt);
  const rawList = extractRawAppsList(rec.apps);
  const apps: ReleaseAppItem[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const obj = rawList[i]!;
    const sizeNum = Number(obj.sizeBytes ?? obj.size ?? 0);
    const filename = asStr(obj.filename) || asStr(obj.fileName);
    const status = asStr(obj.status).toLowerCase();
    let downloadUrl = resolveDownloadUrl(asStr(obj.downloadUrl)) || resolveDownloadUrl(asStr(obj.downloadPath));
    if (filename) downloadUrl = logger.resolveApiRequestPath(`releases/${encodeURIComponent(filename)}`);
    const isAvail = obj.available === true || (obj.available !== false && status === 'available');
    const id = asStr(obj.id) || `release_${String(i + 1)}`;
    const packageName = filename || downloadUrl.split(/[?#]/u)[0] || '';
    apps.push({
      id,
      name: asStr(obj.name) || '玄圭客户端',
      platform: normalizePlatform({ platform: asStr(obj.platform), filename: packageName, id }),
      arch: asStr(obj.arch),
      version: asStr(obj.version),
      filename,
      sizeBytes: Number.isFinite(sizeNum) && sizeNum > 0 ? Math.round(sizeNum) : 0,
      sha256: asStr(obj.sha256),
      changelog: asStr(obj.changelog) || asStr(obj.notes),
      releasedAt: asStr(obj.releasedAt) || asStr(obj.updatedAt),
      available: isAvail && downloadUrl.length > 0,
      downloadUrl: isAvail ? downloadUrl : '',
    });
  }
  return { updatedAt, apps };
}

function mergeWithDefaultSlots(apps: readonly ReleaseAppItem[]): readonly ReleaseAppItem[] {
  const usedIds = new Set<string>();
  const merged: ReleaseAppItem[] = [];
  for (const slot of DEFAULT_SLOTS) {
    const hit = apps.find((it) => !usedIds.has(it.id) && it.platform === slot.slotKey);
    if (hit) {
      usedIds.add(hit.id);
      merged.push({
        ...hit,
        name: hit.name || slot.fallbackName,
        arch: hit.arch || slot.fallbackArch,
        changelog: hit.changelog || slot.fallbackDesc,
        platform: hit.platform || slot.slotKey,
      });
    } else {
      merged.push({
        id: `slot-${slot.slotKey}`,
        name: slot.fallbackName,
        platform: slot.slotKey,
        arch: slot.fallbackArch,
        version: '',
        filename: '',
        sizeBytes: 0,
        sha256: '',
        changelog: slot.fallbackDesc,
        releasedAt: '',
        available: false,
        downloadUrl: '',
      });
    }
  }
  for (const extra of apps) {
    if (!usedIds.has(extra.id)) merged.push(extra);
  }
  return merged;
}

function getPlatformIcon(platform: string): react.JSX.Element {
  if (platform === 'windows') return <antdIcons.WindowsOutlined />;
  if (platform === 'macos') return <antdIcons.AppleOutlined />;
  if (platform === 'android') return <antdIcons.AndroidOutlined />;
  return <antdIcons.CloudDownloadOutlined />;
}

function formatReleaseDate(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  const ts = Date.parse(clean);
  if (!Number.isFinite(ts)) return clean;
  return commonUtils.formatDateTimeLabel({ timestampMs: ts });
}


// ======================================= 2. 单张安装包下载卡片与主视图组件 =======================================

function ReleaseAppCard(props: {
  readonly item: ReleaseAppItem;
  readonly onCopySha: (sha: string) => void;
}): react.JSX.Element {
  const { item } = props;
  const verText = item.version ? `v${item.version.replace(/^v/iu, '')}` : '敬请期待';
  const sizeText = item.sizeBytes > 0 ? commonUtils.formatFileSize({ bytes: item.sizeBytes }) : '—';
  const dateText = formatReleaseDate(item.releasedAt);
  const cardCls = item.available ? 'jb-dl-card jb-dl-card--ready' : 'jb-dl-card jb-dl-card--soon';

  return (
    <article className={cardCls} aria-label={item.name}>
      <div className="jb-dl-card__head">
        <div className="jb-dl-card__icon" aria-hidden="true">{getPlatformIcon(item.platform)}</div>
        <div className="jb-dl-card__titles">
          <h2 className="jb-dl-card__name">{item.name}</h2>
          <span className="jb-dl-card__arch">{item.arch || item.platform || '客户端安装包'}</span>
        </div>
        <antd.Tag color={item.available ? 'success' : 'default'} className="jb-tag-tight">
          {item.available ? '可下载' : '敬请期待'}
        </antd.Tag>
      </div>

      <p className="jb-dl-card__desc">{item.changelog}</p>

      <div className="jb-dl-card__meta">
        <div className="jb-dl-card__kv">
          <span className="jb-dl-card__k">版本</span>
          <span className="jb-dl-card__v">{verText}</span>
        </div>
        <div className="jb-dl-card__kv">
          <span className="jb-dl-card__k">体积</span>
          <span className="jb-dl-card__v">{sizeText}</span>
        </div>
        {dateText && (
          <div className="jb-dl-card__kv">
            <span className="jb-dl-card__k">更新</span>
            <span className="jb-dl-card__v">{dateText}</span>
          </div>
        )}
      </div>

      {item.sha256 && (
        <div className="jb-dl-card__sha">
          <div className="jb-dl-card__sha-head">
            <span>SHA-256 校验值</span>
            <button type="button" className="jb-dl-card__copy-btn"
              onClick={() => props.onCopySha(item.sha256)}>
              <antdIcons.CopyOutlined /><span>复制</span>
            </button>
          </div>
          <code className="jb-dl-card__sha-val" title={item.sha256}>{item.sha256}</code>
        </div>
      )}

      <div className="jb-dl-card__foot">
        {item.available && (
          <a className="jb-dl-card__btn" href={item.downloadUrl} download={item.filename || undefined}>
            <antdIcons.DownloadOutlined />
            <span>一键下载{item.sizeBytes > 0 ? ` (${sizeText})` : ''}</span>
          </a>
        )}
        {!item.available && (
          <button type="button" className="jb-dl-card__btn jb-dl-card__btn--disabled" disabled>
            <antdIcons.ClockCircleOutlined /><span>敬请期待</span>
          </button>
        )}
      </div>
    </article>
  );
}

/** 渲染玄圭 AI 客户端软件分发下载中心（支持登录后侧栏直达与公网 ?nav=downloads 免令牌直开）。 */
export function DownloadsView(props: {
  readonly standalonePublic?: boolean;
  readonly onEnterConsole?: () => void;
}): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const theme = uiStoreMod.useUiStore((s) => s.theme);
  const toggleTheme = uiStoreMod.useUiStore((s) => s.toggleTheme);
  const [loading, setLoading] = react.useState(true);
  const [errorText, setErrorText] = react.useState('');
  const [updatedAt, setUpdatedAt] = react.useState('');
  const [apps, setApps] = react.useState<readonly ReleaseAppItem[]>();
  const reqSeq = react.useRef(0);
  const request = react.useRef<AbortController | null>(null);

  const loadManifest = react.useCallback(async (): Promise<void> => {
    const seq = ++reqSeq.current;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setErrorText('');
    try {
      const apiUrl = logger.resolveApiRequestPath('api/releases/manifest');
      const resp = await fetch(apiUrl, { cache: 'no-store', signal: controller.signal });
      if (!resp.ok) throw new Error(`HTTP ${String(resp.status)}`);
      const body: unknown = await resp.json();
      if (seq !== reqSeq.current) return;
      if (!body || typeof body !== 'object' || !('apps' in body) || !body.apps || typeof body.apps !== 'object') {
        throw new Error('下载清单格式无效');
      }
      const parsed = parseManifestApps(body);
      setUpdatedAt(parsed.updatedAt);
      setApps(parsed.apps);
    } catch (err: unknown) {
      if (seq !== reqSeq.current || controller.signal.aborted) return;
      setErrorText(commonUtils.extractErrorMessage({ err, fallback: '获取下载清单失败，请稍后重试' }));
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, []);

  react.useEffect(() => {
    void loadManifest();
    return () => {
      reqSeq.current += 1;
      request.current?.abort();
    };
  }, [loadManifest]);

  const handleCopySha = (sha: string): void => {
    void commonUtils.copyTextSafe({ text: sha }).then((ok) => {
      if (ok) void antdMsg.success('已复制 SHA-256 校验值');
      else void antdMsg.warning('复制失败，请手动选取 SHA-256 校验值');
    });
  };

  const displayItems = react.useMemo(() => apps ? mergeWithDefaultSlots(apps) : [], [apps]);
  const readyCount = displayItems.filter((it) => it.available).length;
  const updatedLabel = formatReleaseDate(updatedAt);
  const isLight = theme === 'light';
  const shellClass = props.standalonePublic ? 'jb-dl-page jb-dl-page--standalone' : 'jb-dl-page';

  return (
    <main className={shellClass} aria-label="玄圭 AI 软件分发下载中心">
      <div className="jb-dl-inner">
        <header className="jb-dl-header">
          <div className="jb-dl-header__brand">
            <span className="jb-dl-header__logo" aria-hidden="true">
              <img src={logger.resolveApiRequestPath('avatars/brand-icon.png')} alt="" className="jb-brand-icon-img" />
            </span>
            <div className="jb-dl-header__titles">
              <h1 className="jb-dl-header__title">玄圭 AI 客户端下载中心</h1>
              <p className="jb-dl-header__sub">
                官方安装包公网直连分发（免登录令牌）· 已就绪 {String(readyCount)} 项
                {updatedLabel ? ` · 清单更新于 ${updatedLabel}` : ''}
              </p>
            </div>
          </div>
          <div className="jb-dl-header__actions">
            <antd.Button disabled={loading} icon={<antdIcons.ReloadOutlined spin={loading} />}
              onClick={() => void loadManifest()}>刷新清单</antd.Button>
            {props.standalonePublic && (
              <>
                <antd.Button icon={isLight ? <antdIcons.MoonOutlined /> : <antdIcons.SunOutlined />}
                  onClick={toggleTheme}>{isLight ? '深色' : '护眼绿'}</antd.Button>
                {props.onEnterConsole && (
                  <antd.Button type="primary" icon={<antdIcons.LoginOutlined />}
                    onClick={props.onEnterConsole}>进入控制台</antd.Button>
                )}
              </>
            )}
          </div>
        </header>

        {errorText && (
          <antd.Alert type="warning" showIcon message="下载清单拉取异常" description={errorText} />
        )}

        {loading && !apps && (
          <div className="jb-dl-grid" role="status" aria-label="正在读取官方发布清单">
            {DEFAULT_SLOTS.map((slot) => (
              <div className="jb-dl-card" key={slot.slotKey}><antd.Skeleton active paragraph={{ rows: 6 }} /></div>
            ))}
          </div>
        )}
        {apps && (
          <section className="jb-dl-grid" aria-label="客户端安装包列表">
            {displayItems.map((item) => (
              <ReleaseAppCard key={item.id} item={item} onCopySha={handleCopySha} />
            ))}
          </section>
        )}

        <footer className="jb-dl-footer">
          <span>复制地址栏中带有 ?nav=downloads 的链接，好友打开后即可下载。</span>
        </footer>
      </div>
    </main>
  );
}
