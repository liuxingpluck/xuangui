/**
 * JimuBots 桌面壳子状态诊断面板交互脚本（`apps/shell/ui/app.js`）：
 * 1. 通过 Tauri IPC（`window.__TAURI__.core.invoke`）拉取主服务健康状态、零 C 盘路径与托管程序列表；
 * 2. 渲染主服务状态徽章、便携目录校验结果与托管外部服务卡片（支持独立窗口、浏览器打开与单项重启）；
 * 3. 监听 `shell://status-updated` 与 `shell://focus-program` 事件并定时轮询；脱离 Tauri 时自动进入只读浏览器预览模式。
 */
(() => {
  'use strict';

  //==========================================================
  //  1. 运行时上下文、DOM 节点引用与轻量元素构造工具
  //==========================================================

  // 1. 检测 Tauri 注入上下文并缓存页面各展示/交互 DOM 元素引用
  const tauri = typeof window !== 'undefined' ? window.__TAURI__ : null;
  const hasTauri = Boolean(tauri?.core && typeof tauri.core.invoke === 'function');
  const $ = (id) => document.getElementById(id);
  const el = {
    statusBadge: $('status-badge'), zeroCBadge: $('zero-c-badge'),
    endpoint: $('val-endpoint'), launchMode: $('val-launch-mode'), pid: $('val-pid'), health: $('val-health'),
    dataDir: $('val-data-dir'), webview2Dir: $('val-webview2-dir'), logFile: $('val-log-file'),
    programsCount: $('programs-count'), programsSource: $('programs-source'), programsList: $('programs-list'),
    banner: $('feedback-banner'), btnRefresh: $('btn-refresh'), btnRestartBackend: $('btn-restart-backend'),
  };
  const MODE_LABELS = { detachable: '可拆独立窗口', embedded: '主窗内嵌', external: '外部浏览器' };
  let focusedProgramName = null;

  /** 将未知异常对象安全提取为可读错误文本。 */
  const errMsg = (err) => String(err?.message ?? err);

  /** 创建带类名与纯文本内容的 DOM 节点，避免拼接 HTML 引发注入风险。 */
  const mk = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };

  /** 创建带点击回调与禁用状态的非提交按钮节点。 */
  const mkBtn = (cls, text, onClick, disabled = false) => {
    const b = mk('button', cls, text);
    b.type = 'button';
    b.disabled = disabled;
    b.addEventListener('click', onClick);
    return b;
  };


  //==========================================================
  //  2. 界面状态反馈与诊断视图渲染
  //==========================================================

  /** 展示或隐藏顶部操作反馈横幅（支持普通提示与错误告警样式）。 */
  function showBanner(message, isError = false) {
    el.banner.textContent = message || '';
    el.banner.classList.toggle('banner-error', Boolean(message) && isError);
    el.banner.classList.toggle('hidden', !message);
  }

  /** 根据主服务生命周期状态与健康检查结果更新顶部状态徽章。 */
  function applyStatusBadge(state, healthOk) {
    const [text, cls] = healthOk || state === 'ready'
      ? ['主服务就绪', 'pill-ready']
      : state === 'starting'
        ? ['启动中', 'pill-starting']
        : [state === 'missing' ? '未找到后端' : '未就绪', 'pill-error'];
    el.statusBadge.className = `status-pill ${cls}`;
    el.statusBadge.textContent = text;
  }

  /** 渲染托管外部服务列表，并在存在高亮程序名时突出显示对应卡片。 */
  function renderPrograms(programs, available) {
    // 1. 更新计数与数据源提示，空列表时展示对应空状态占位文案
    const list = Array.isArray(programs) ? programs : [];
    el.programsCount.textContent = String(list.length);
    el.programsSource.textContent = `GET /api/programs · ${available ? '已连接' : '主服务暂未挂载'}`;
    el.programsList.replaceChildren();
    if (list.length === 0) {
      el.programsList.appendChild(mk('div', 'empty-state', available
        ? '当前暂无已配置的托管外部服务。'
        : '主服务未暴露 /api/programs（仅运行时托管扩展服务后自动显示在此）。'));
      return;
    }


    // 2. 逐项构建托管程序元信息与操作按钮卡片并挂载到列表容器
    for (const prog of list) {
      const card = mk('div', `program-item${focusedProgramName === prog.name ? ' highlighted' : ''}`);
      const meta = mk('div', 'program-meta');
      const titleRow = mk('div', 'program-title-row');
      const isOk = prog.state === 'ready' || prog.state === 'running';
      titleRow.append(
        mk('span', 'program-title', prog.title || prog.name),
        mk('span', `pill-tag ${isOk ? 'pill-ok' : 'pill-starting'}`, prog.state || 'unknown'),
        mk('span', 'count-pill', MODE_LABELS[prog.window_mode] || String(prog.window_mode || 'detachable')),
      );
      const urlText = prog.url
        ? `${prog.name} · ${prog.url}`
        : `${prog.name}${prog.note ? ` · ${prog.note}` : ' · 暂无可用回环地址'}`;
      meta.append(titleRow, mk('div', 'program-url mono', urlText));

      const actions = mk('div', 'program-actions');
      actions.append(
        mkBtn('btn btn-primary btn-sm', '独立窗口打开', () => openDetachedWindow(prog), !prog.url),
        mkBtn('btn btn-sm', '浏览器打开', () => openInBrowser(prog), !prog.url),
        mkBtn('btn btn-sm', '重启', () => restartProgram(prog)),
      );
      card.append(meta, actions);
      el.programsList.appendChild(card);
    }
  }

  /** 将桌面壳子返回的全量 `SupervisorStatus` 状态快照渲染至面板各区块。 */
  function renderStatus(status) {
    if (!status) return;
    applyStatusBadge(status.state, status.health_ok);
    el.endpoint.textContent = status.base_url || '-';
    el.launchMode.textContent = status.launch_mode ? `${status.launch_mode} (${status.backend_path || '-'})` : '-';
    el.pid.textContent = status.backend_pid
      ? `${status.backend_pid}${status.managed_by_shell ? ' (Job Object 受控)' : ''}`
      : status.health_ok ? '外部已有实例运行' : '未启动';
    el.health.textContent = status.health_ok
      ? `${status.backend_version ? `V${status.backend_version}` : 'ok'}${status.backend_engine ? ` · ${status.backend_engine}` : ''} (/api/health 正常)`
      : status.last_error || '等待 /api/health 响应…';
    if (status.paths) {
      el.dataDir.textContent = status.paths.data_dir || '-';
      el.webview2Dir.textContent = status.paths.webview2_dir || '-';
      el.logFile.textContent = status.paths.log_file || '-';
      const zeroOk = Boolean(status.paths.zero_c_drive_verified);
      el.zeroCBadge.className = `pill-tag ${zeroOk ? 'pill-ok' : 'pill-error'}`;
      el.zeroCBadge.textContent = zeroOk ? '零 C 盘已锁定' : '检测到 C 盘路径告警';
    }
    renderPrograms(status.programs, status.programs_available);
    if (status.last_error && !status.health_ok && status.state !== 'starting') showBanner(status.last_error, true);
    else if (status.health_ok && el.banner.classList.contains('banner-error')) showBanner('');
  }


  //==========================================================
  //  3. Tauri 原生 IPC 命令封装与面板交互动作
  //==========================================================

  /** 统一调用 Tauri 壳子 IPC 命令；浏览器预览态下抛出明确中文提示。 */
  async function invokeShell(cmd, args = {}) {
    if (!hasTauri) throw new Error('当前在普通浏览器中预览（请启动 jimubots.exe 使用真实桌面壳能力）');
    return tauri.core.invoke(cmd, args);
  }

  /** 主动拉取最新壳子与后端状态快照并刷新界面。 */
  async function refreshStatus() {
    try { renderStatus(await invokeShell('get_shell_status')); }
    catch (err) { showBanner(errMsg(err), true); }
  }

  /** 触发桌面壳子经 Windows Job Object 清理子进程树并重启主服务。 */
  async function restartMainBackend() {
    el.btnRestartBackend.disabled = true;
    showBanner('正在经 Job Object 清理并重启主服务…');
    try {
      const status = await invokeShell('restart_backend');
      renderStatus(status);
      showBanner(status.health_ok ? '主服务已重启并就绪。' : '主服务重启指令已执行，正在等待就绪。');
    } catch (err) {
      showBanner(`重启主服务失败：${errMsg(err)}`, true);
    } finally {
      el.btnRestartBackend.disabled = false;
    }
  }

  /** 请求壳子以分类隔离原生独立窗口打开或聚焦指定托管程序。 */
  async function openDetachedWindow(prog) {
    if (!prog?.url) return;
    try {
      const res = await invokeShell('open_program_window', { name: prog.name, title: prog.title || prog.name, url: prog.url });
      showBanner(res?.reused ? `已聚焦前置独立窗口：${res.title}` : `已弹出独立窗口：${res.title}`);
    } catch (err) {
      showBanner(`打开独立窗口失败：${errMsg(err)}`, true);
    }
  }

  /** 请求壳子调用浏览器打开指定托管程序的回环地址。 */
  async function openInBrowser(prog) {
    if (!prog?.url) return;
    try { await invokeShell('open_program_browser', { url: prog.url }); }
    catch (err) { showBanner(`浏览器打开失败：${errMsg(err)}`, true); }
  }

  /** 向主服务转发单个托管外部程序的重启指令并刷新状态。 */
  async function restartProgram(prog) {
    if (!prog) return;
    const label = prog.title || prog.name;
    showBanner(`正在请求重启 ${label}…`);
    try {
      await invokeShell('restart_program', { name: prog.name });
      showBanner(`已提交重启指令：${label}`);
      await refreshStatus();
    } catch (err) {
      showBanner(errMsg(err), true);
    }
  }


  //==========================================================
  //  4. 按钮事件绑定、Tauri 推送订阅与初始启动引导
  //==========================================================

  // 1. 绑定顶部手动刷新与重启主服务按钮事件
  el.btnRefresh.addEventListener('click', refreshStatus);
  el.btnRestartBackend.addEventListener('click', restartMainBackend);

  // 2. 在 Tauri 运行时订阅状态推送并启动前台轮询，否则降级展示静态预览提示
  if (hasTauri) {
    if (typeof tauri.event?.listen === 'function') {
      tauri.event.listen('shell://status-updated', (ev) => { if (ev?.payload) renderStatus(ev.payload); });
      tauri.event.listen('shell://focus-program', (ev) => { focusedProgramName = ev?.payload ? String(ev.payload) : null; refreshStatus(); });
    }
    refreshStatus();
    setInterval(() => { if (!document.hidden) refreshStatus(); }, 3000);
  } else {
    applyStatusBadge('preview', false);
    el.zeroCBadge.textContent = '浏览器预览模式';
    el.zeroCBadge.className = 'pill-tag pill-starting';
    showBanner('当前以静态网页预览模式打开；运行 jimubots.exe 后将自动拉起主服务与托盘控制。');
  }
})();
