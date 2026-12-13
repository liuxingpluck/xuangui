/**
 * JimuBots 桌面壳子冷启动引导页脚本（`apps/shell/ui/boot.js`）：
 * 1. 读取 Rust 初始化脚本注入的后端回环地址、壳子版本号与实例显示名，渲染首屏连接状态与托盘退出提示；
 * 2. 持续轮询 `<server>/api/health` 探针，后端就绪后无缝 `window.location.replace` 跳转至主服务界面；
 * 3. 若超过前 5 次快速重试仍未就绪，自动降频至 2 秒间隔并切换为“休假中 / 等待后端就绪”提示文案。
 */
(() => {
  'use strict';

  // 1. 解析 Tauri 初始化脚本注入的运行参数并归一化展示信息
  const server = (window.__JIMUBOTS_SERVER__ || 'http://127.0.0.1:30186').replace(/\/+$/, '');
  const shellVersion = String(window.__JIMUBOTS_SHELL_VERSION__ || '1.001').trim().replace(/^v/i, '') || '1.001';
  const appName = String(window.__JIMUBOTS_APP_NAME__ || '玄圭AI').trim() || '玄圭AI';
  window.__JIMUBOTS_SHELL_VERSION__ = shellVersion;

  // 2. 获取引导页占位元素并写入初始标题与托盘驻留说明
  let attempts = 0;
  const $ = (id) => document.getElementById(id);
  const [faceEl, titleEl, detailEl, hintEl] = ['face', 'title', 'detail', 'quit-hint'].map($);

  document.title = `${appName} V${shellVersion}`;
  if (titleEl) titleEl.textContent = `正在连接 ${appName} V${shellVersion}…`;
  if (hintEl) hintEl.textContent = `关闭窗口将收起至右下角托盘；右键托盘图标「彻底退出 ${appName}」可退出并清理全部子服务。`;

  /** 探测主服务 `/api/health` 就绪态；成功则直接跳转主界面，失败则按退避间隔定时重试。 */
  async function tryConnect() {
    attempts += 1;
    if (detailEl) detailEl.textContent = server;
    try {
      await fetch(`${server}/api/health`, { mode: 'no-cors', cache: 'no-store' });
      window.location.replace(`${server}/`);
    } catch {
      const delay = attempts <= 5 ? 800 : 2000;
      if (faceEl) faceEl.textContent = attempts > 5 ? '(－_－) zzZ' : '(・ω・)';
      if (titleEl) titleEl.textContent = attempts > 5 ? `休假中 / 等待后端就绪 (壳子 V${shellVersion})` : `正在连接 ${appName} V${shellVersion}…`;
      if (detailEl) detailEl.textContent = `等待后端响应：${server}（${(delay / 1000).toFixed(1)} 秒后重试）`;
      window.setTimeout(tryConnect, delay);
    }
  }

  // 3. 启动首轮后端健康探测
  void tryConnect();
})();
