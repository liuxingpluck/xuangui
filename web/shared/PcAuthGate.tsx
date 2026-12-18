/**
 * 积木 AI PC 端公网 Bearer 访问令牌鉴权门禁组件（`PcAuthGate`）。
 * 1. 无感探测：启动期展示极简校验加载卡，本机回环（`127.0.0.1`）或已持有有效令牌时直接放行进入主界面。
 * 2. 令牌门禁：公网反代返回 401 时展示高对比度令牌输入框、记住登录选项与即时错误提示，校验通过后立即初始化全站数据。
 * 3. 挂载方：`web/App.tsx`，协同 `web/stores/UiStore.ts`。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as logger from '../core/Logger.ts';
import * as errorUtils from '../utils/CommonUtils.ts';
import * as uiStore from '../stores/UiStore.ts';


// ======================================= 属性契约与 PC 端令牌登录门禁组件 =======================================

/** 渲染 PC 端鉴权探测过渡页与公网 Bearer 访问令牌登录门禁卡片。 */
export function PcAuthGate(props: { readonly onAuthenticated: () => void }): react.JSX.Element {
  const [tokenInput, setTokenInput] = react.useState('');
  const [rememberLogin, setRememberLogin] = react.useState(true);
  const [localError, setLocalError] = react.useState('');
  const { authState, authSubmitting, authError, clearAuthError, loginWithToken } = uiStore.useUiStore();

  const handleSubmit = async (ev: react.FormEvent): Promise<void> => {
    ev.preventDefault();
    if (authSubmitting) return;
    setLocalError('');
    try {
      const ok = await loginWithToken({ token: tokenInput, remember: rememberLogin });
      if (ok) { setTokenInput(''); props.onAuthenticated(); }
    } catch (err: unknown) {
      setLocalError(errorUtils.extractErrorMessage({ err, fallback: '令牌校验失败，请重试' }));
    }
  };

  if (authState === 'checking') {
    return (
      <main className="jb-auth-shell" aria-label="正在校验访问权限">
        <div className="jb-auth-card jb-auth-card--checking">
          <div className="jb-auth-card__logo" aria-hidden="true">
            <img src={logger.resolveApiRequestPath('avatars/brand-icon.png')} alt="" className="jb-brand-icon-img" />
          </div>
          <h1 className="jb-auth-card__title">玄圭 AI</h1>
          <div className="jb-auth-card__checking-row">
            <antd.Spin size="small" /><span>正在校验安全访问权限…</span>
          </div>
        </div>
      </main>
    );
  }

  const shownError = authError || localError;
  return (
    <main className="jb-auth-shell" aria-label="公网安全令牌登录">
      <section className="jb-auth-card">
        <div className="jb-auth-card__head">
          <div className="jb-auth-card__logo" aria-hidden="true">
            <img src={logger.resolveApiRequestPath('avatars/brand-icon.png')} alt="" className="jb-brand-icon-img" />
          </div>
          <div>
            <h1 className="jb-auth-card__title">玄圭 AI 控制台</h1>
            <p className="jb-auth-card__subtitle">
              当前通过公网或非本机回环地址访问，请输入 config.yaml 中配置的 server.token 解锁工作台。
            </p>
          </div>
        </div>

        {shownError && <antd.Alert type="error" showIcon message={shownError} className="jb-auth-card__alert" />}

        <form className="jb-auth-card__form" onSubmit={(ev) => void handleSubmit(ev)}>
          <label className="jb-auth-card__label" htmlFor="jb-pc-token-input">访问令牌（Bearer Token）</label>
          <antd.Input.Password id="jb-pc-token-input" size="large" autoFocus
            data-sensitive="true" autoComplete="current-password"
            placeholder="输入或粘贴 server.token 访问令牌…" value={tokenInput}
            onChange={(ev) => {
              if (authError) clearAuthError();
              if (localError) setLocalError('');
              setTokenInput(ev.target.value);
            }} />
          <div className="jb-auth-card__remember">
            <antd.Checkbox checked={rememberLogin} onChange={(ev) => setRememberLogin(ev.target.checked)}>
              记住登录（在当前浏览器持久保留访问令牌）
            </antd.Checkbox>
          </div>
          <antd.Button type="primary" htmlType="submit" size="large" block loading={authSubmitting}
            icon={<antdIcons.LoginOutlined />} className="jb-auth-card__submit">验证并进入</antd.Button>
        </form>

        <button type="button" className="jb-auth-card__dl-link" onClick={() => {
          errorUtils.syncDeepLinkToUrl({ nav: 'downloads' });
          uiStore.useUiStore.getState().setActiveNav({ nav: 'downloads' });
        }}>
          <antdIcons.CloudDownloadOutlined />
          <span>前往客户端下载中心（Windows / macOS / Android APK）</span>
        </button>

        <div className="jb-auth-card__hint">
          本机回环（127.0.0.1）访问无需输入令牌；填完提交即刻解锁，任意接口返回 401 时自动回到本门禁。
        </div>
      </section>
    </main>
  );
}
