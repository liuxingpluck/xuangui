//! JimuBots 极简零业务逻辑桌面壳子核心模块：
//! 1. 零 C 盘 WebView2 双重锁定；
//! 2. 系统托盘（隐藏不退、刷新界面、动态外部程序菜单、重启后端、彻底退出）；
//! 3. `window_mode: detachable` 独立多窗口（已开聚焦不重复开，复用零 C 盘 WebView2 缓存）；
//! 4. `:30189` 热换版成功后自动同步原生窗口标题与刷新主窗口，退出时经 Windows Job Object 一次性清零整棵子进程树。

pub mod attention;
pub mod control_api;
pub mod crash_log;
pub mod job;
pub mod native_window;
pub mod supervisor;

use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::utils::config::WindowEffectsConfig;
use tauri::webview::{Color, NewWindowResponse, PageLoadEvent};
use tauri::window::{Effect, EffectsBuilder};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use crate::control_api::{BackdropKind, OpenWindowOutcome, OpenWindowPayload, ThemeOutcome, ThemeRequestPayload};
use crate::job::{apply_no_window_flag, ProcessJob};
use crate::native_window::{
    build_ext_window_label, build_jb_window_label, build_loopback_window_label, classify_native_target_with_ports,
    derive_window_title_with_brand, is_main_navigation_allowed, is_same_origin_url, is_trusted_ipc_label,
    resolve_ext_webview2_dir, NativeTarget, NativeWindowKind, MAX_EXT_WINDOWS,
};
use crate::supervisor::{
    build_single_instance_mutex_name, dispatch_window_mode, format_hot_update_tray_label, format_window_title_for_profile,
    resolve_current_shell_profile, validate_loopback_url, BackendSupervisor, ProgramDispatchAction, ProgramItem, ShellConfig,
    ShellProfile, SupervisorStatus, DEFAULT_SHELL_CONTROL_PORT, DEFAULT_SHELL_VERSION, DEFAULT_TRIAL_PORT, LOOPBACK_HOST,
    SHELL_VERSION,
};

const MAIN_WINDOW_LABEL: &str = "main";
const STARTUP_DARK_COLOR: Color = Color(10, 12, 16, 255);
const TRAY_ID: &str = "jimubots-tray";
const MENU_OPEN_MAIN: &str = "open_main";
const MENU_OPEN_CTLIST: &str = "open_ctlist";
const MENU_RELOAD_MAIN: &str = "reload_main";
const MENU_HOT_UPDATE_STATUS: &str = "hot_update_status";
const MENU_CHECK_HOT_UPDATE: &str = "check_hot_update";
const MENU_RESTART_BACKEND: &str = "restart_backend";
const MENU_QUIT_APP: &str = "quit_app";
const MENU_NO_PROGRAMS: &str = "no_programs";
const MENU_PROG_PREFIX: &str = "prog::";

#[cfg(target_os = "windows")]
const WINDOWS_NOTIFY_PS_SCRIPT: &str = r#"$ErrorActionPreference='Stop'; $title=[Environment]::GetEnvironmentVariable('JIMU_NOTIFY_TITLE'); $body=[Environment]::GetEnvironmentVariable('JIMU_NOTIFY_BODY'); if([string]::IsNullOrWhiteSpace($title)){$title='玄圭AI'}; if([string]::IsNullOrWhiteSpace($body)){$body=$title}; $shown=$false
try { [Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]|Out-Null; [Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom.XmlDocument,ContentType=WindowsRuntime]|Out-Null; $eT=[System.Security.SecurityElement]::Escape($title); $eB=[System.Security.SecurityElement]::Escape($body); $xml=New-Object Windows.Data.Xml.Dom.XmlDocument; $xml.LoadXml("<toast><visual><binding template='ToastText02'><text id='1'>$eT</text><text id='2'>$eB</text></binding></visual></toast>"); $toast=[Windows.UI.Notifications.ToastNotification]::new($xml); [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe').Show($toast); $shown=$true } catch { $shown=$false }
if(-not $shown){ try { Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $ni=New-Object System.Windows.Forms.NotifyIcon; $ni.Icon=[System.Drawing.SystemIcons]::Information; $ni.BalloonTipIcon=[System.Windows.Forms.ToolTipIcon]::Info; $ni.BalloonTipTitle=$title; $ni.BalloonTipText=$body; $ni.Visible=$true; $ni.ShowBalloonTip(5000); Start-Sleep -Milliseconds 5500; $ni.Dispose() } catch {} }"#;

/// 跨平台派发托盘原生右下角桌面通知（Windows 下后台线程无黑框拉起 PowerShell，严格经环境变量传参防注入）。
pub fn dispatch_desktop_notification(payload: control_api::NotifyPayload) -> bool {
    #[cfg(target_os = "windows")]
    {
        let res = std::thread::Builder::new().name("jimubots-shell-notify".into()).spawn(move || {
            let mut cmd = Command::new("powershell.exe");
            cmd.args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-STA", "-Command", WINDOWS_NOTIFY_PS_SCRIPT])
                .env("JIMU_NOTIFY_TITLE", &payload.title)
                .env("JIMU_NOTIFY_BODY", &payload.body)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            if let Some(url) = payload.url.as_deref() { cmd.env("JIMU_NOTIFY_URL", url); }
            apply_no_window_flag(&mut cmd);
            if let Err(err) = cmd.status() { eprintln!("[jimubots-shell] WARN: 弹出 Windows 原生通知失败：{err}"); }
        });
        res.map_err(|err| eprintln!("[jimubots-shell] WARN: 启动桌面通知线程失败：{err}")).is_ok()
    }
    #[cfg(not(target_os = "windows"))]
    {
        eprintln!("[jimubots-shell] notify: title={:?} body={:?} url={:?}", payload.title, payload.body, payload.url);
        true
    }
}

/// 按运行档案生成桌面壳子启动阶段主窗口默认标题（统一读取 `version.json` 注入的 `SHELL_VERSION`）。
pub fn initial_main_window_title_for_profile(profile: &ShellProfile) -> String {
    format_window_title_for_profile(profile, SHELL_VERSION)
}

/// 生成桌面壳子启动阶段主窗口默认标题（统一读取 `version.json` 注入的 `SHELL_VERSION`）。
pub fn initial_main_window_title() -> String { initial_main_window_title_for_profile(&ShellProfile::legacy()) }

/// 当后端健康探针就绪且返回有效 `version` 时，按运行档案计算需同步至原生标题栏的窗口标题。
pub fn resolve_synced_window_title_for_profile(profile: &ShellProfile, status: &SupervisorStatus) -> Option<String> {
    if !status.health_ok { return None; }
    let ver = status.backend_version.as_deref()?.trim();
    (!ver.is_empty()).then(|| format_window_title_for_profile(profile, ver))
}

/// 当后端健康探针就绪且返回有效 `version` 时，计算需同步至原生标题栏的窗口标题。
pub fn resolve_synced_window_title(status: &SupervisorStatus) -> Option<String> {
    resolve_synced_window_title_for_profile(&ShellProfile::legacy(), status)
}

/// 构建注入主 WebView 的初始化脚本（按运行档案注入后端地址、壳子版本号、控制 API 端口与实例显示名）。
pub fn build_init_script_with_profile(server_url: &str, shell_version: &str, control_port: u16, profile: &ShellProfile) -> String {
    let default_srv = format!("http://{LOOPBACK_HOST}:{}", profile.default_server_port);
    let server_json = serde_json::to_string(server_url).unwrap_or_else(|_| serde_json::to_string(&default_srv).unwrap_or_default());
    let ver_json = serde_json::to_string(shell_version).unwrap_or_else(|_| format!("\"{DEFAULT_SHELL_VERSION}\""));
    let app_json = serde_json::to_string(&profile.app_display_name).unwrap_or_else(|_| "\"玄圭AI\"".into());
    format!(
        "window.__JIMUBOTS_SERVER__ = {server_json};\nwindow.__JIMUBOTS_SHELL_VERSION__ = {ver_json};\nwindow.__JIMUBOTS_SHELL_CONTROL_PORT__ = {control_port};\nwindow.__JIMUBOTS_APP_NAME__ = {app_json};"
    )
}

/// 构建注入主 WebView 的初始化脚本（在每次文档加载前注入后端地址、壳子版本号与控制 API 端口）。
pub fn build_init_script_with_control(server_url: &str, shell_version: &str, control_port: u16) -> String {
    build_init_script_with_profile(server_url, shell_version, control_port, &ShellProfile::legacy())
}

/// 构建注入主 WebView 的初始化脚本（在每次文档加载前注入后端地址与壳子版本号）。
pub fn build_init_script(server_url: &str, shell_version: &str) -> String {
    build_init_script_with_control(server_url, shell_version, DEFAULT_SHELL_CONTROL_PORT)
}

/// 判定刷新主窗口时是否需要直接重新导航至 `http://127.0.0.1:{port}/`；
/// 已在目标回环地址时返回 `None`，由调用方执行 `window.location.reload()`。
pub fn should_navigate_instead_of_reload(current_url: &str, port: u16, health_ok: bool) -> Option<String> {
    if !health_ok { return None; }
    if let Ok(u) = tauri::Url::parse(current_url) {
        if u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1" | "localhost")) && u.port_or_known_default() == Some(port) {
            return None;
        }
    }
    Some(format!("http://{LOOPBACK_HOST}:{port}/"))
}

/// 已应用到原生窗口的主题与 DWM 材质状态缓存（用于幂等去重与降级追踪）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellThemeAppliedState {
    pub theme: String,
    pub requested_backdrop: BackdropKind,
    pub effective_backdrop: BackdropKind,
    pub applied_label: String,
    pub degraded: bool,
    pub forced: Option<String>,
    pub reason: Option<String>,
    pub applied_on_window: bool,
}

impl Default for ShellThemeAppliedState {
    fn default() -> Self {
        Self {
            theme: "dark".into(), requested_backdrop: BackdropKind::None, effective_backdrop: BackdropKind::None,
            applied_label: "none".into(), degraded: false, forced: None, reason: None, applied_on_window: false,
        }
    }
}

/// 主题与操作系统 DWM 能力匹配计算结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThemeBackdropPlan {
    pub effective_backdrop: BackdropKind,
    pub applied_label: String,
    pub degraded: bool,
    pub forced: Option<String>,
    pub reason: Option<String>,
}

impl ThemeBackdropPlan {
    /// 构造主题 DWM 材质计算计划。
    fn new(effective_backdrop: BackdropKind, applied_label: &str, degraded: bool, forced: Option<String>, reason: Option<String>) -> Self {
        Self { effective_backdrop, applied_label: applied_label.into(), degraded, forced, reason }
    }
}

/// 强制使用纯实色背景（禁用 DWM 透明材质）的主题标识集合。
pub fn is_opaque_only_theme(theme: &str) -> bool {
    matches!(theme.trim().to_ascii_lowercase().as_str(), "claude-warm" | "eyecare-green")
}

/// 根据主题名称推导原生窗口明暗系与实色底色（与 `Chat.css` 颜色严格对齐）。
pub fn theme_window_chrome(theme: &str) -> (Theme, Color) {
    match theme.trim().to_ascii_lowercase().as_str() {
        "claude-warm" => (Theme::Light, Color(245, 240, 230, 255)),
        "eyecare-green" => (Theme::Light, Color(199, 237, 204, 255)),
        "pure-white" | "light" => (Theme::Light, Color(255, 255, 255, 255)),
        _ => (Theme::Dark, STARTUP_DARK_COLOR),
    }
}

/// 依据主题名称与当前 Windows Build 号计算最终 DWM 材质及优雅降级策略（纯函数可单测）。
pub fn resolve_theme_backdrop_plan(theme: &str, requested: BackdropKind, windows_build: Option<u32>) -> ThemeBackdropPlan {
    let norm = theme.trim().to_ascii_lowercase();
    if is_opaque_only_theme(&norm) {
        let on = requested != BackdropKind::None;
        return ThemeBackdropPlan::new(
            BackdropKind::None, "none", on,
            on.then(|| "opaque_theme".into()),
            on.then(|| format!("theme_{norm}_requires_opaque")),
        );
    }
    if requested == BackdropKind::None {
        return ThemeBackdropPlan::new(BackdropKind::None, "none", false, None, None);
    }
    match windows_build {
        Some(b) if b >= 22621 => ThemeBackdropPlan::new(requested, requested.as_str(), false, None, None),
        Some(b) if b >= 22000 => match requested {
            BackdropKind::Tabbed => ThemeBackdropPlan::new(BackdropKind::Mica, "mica", true, None, Some("win11_21h2_tabbed_fallback_mica".into())),
            other => ThemeBackdropPlan::new(other, other.as_str(), false, None, None),
        },
        Some(b) if b >= 17763 => match requested {
            BackdropKind::Acrylic => ThemeBackdropPlan::new(BackdropKind::Acrylic, "acrylic", false, None, None),
            BackdropKind::Mica | BackdropKind::Tabbed => ThemeBackdropPlan::new(BackdropKind::Acrylic, "win10_fallback", true, None, Some("win10_dwm_acrylic_fallback".into())),
            BackdropKind::None => ThemeBackdropPlan::new(BackdropKind::None, "none", false, None, None),
        },
        _ => ThemeBackdropPlan::new(BackdropKind::None, "fallback", true, None, Some("unsupported_os_dwm".into())),
    }
}

/// Windows `ntdll!RtlGetVersion` 所需的 `OSVERSIONINFOW` 原生结构体布局。
#[cfg(windows)]
#[repr(C)]
struct OsVersionInfoW {
    dw_os_version_info_size: u32, dw_major_version: u32, dw_minor_version: u32,
    dw_build_number: u32, dw_platform_id: u32, sz_csd_version: [u16; 128],
}

#[cfg(windows)]
#[link(name = "ntdll")]
extern "system" { fn RtlGetVersion(lp_version_information: *mut OsVersionInfoW) -> i32; }

/// 读取当前 Windows 真实 Build 号（经由 `ntdll!RtlGetVersion` 绕开清单伪装）。
pub fn query_windows_build_number() -> Option<u32> {
    #[cfg(windows)]
    {
        let mut info = OsVersionInfoW {
            dw_os_version_info_size: std::mem::size_of::<OsVersionInfoW>() as u32,
            dw_major_version: 0, dw_minor_version: 0, dw_build_number: 0, dw_platform_id: 0, sz_csd_version: [0; 128],
        };
        (unsafe { RtlGetVersion(&mut info) } == 0 && info.dw_build_number > 0).then_some(info.dw_build_number)
    }
    #[cfg(not(windows))]
    None
}

/// 清除窗口 DWM 特效并将 WebView 与外层原生窗口统一设置为纯实色底色。
fn set_solid_bg(win: &WebviewWindow, bg: Color) {
    let _ = win.set_effects(None::<WindowEffectsConfig>);
    let _ = win.set_background_color(Some(bg));
    let _ = win.as_ref().window().set_background_color(Some(bg));
}

/// 将指定主题明暗系与 DWM 材质应用到单个 WebView 窗口；套用特效失败时自动回退实色并返回 `false`。
fn apply_theme_to_webview_window(win: &WebviewWindow, theme: &str, backdrop: BackdropKind) -> bool {
    let (win_theme, solid_bg) = theme_window_chrome(theme);
    let _ = win.set_theme(Some(win_theme));
    let effect = match backdrop {
        BackdropKind::None => { set_solid_bg(win, solid_bg); return true; }
        BackdropKind::Mica => Effect::Mica,
        BackdropKind::Acrylic => Effect::Acrylic,
        BackdropKind::Tabbed => Effect::Tabbed,
    };
    // 先透明化 WebView2 表面并清除 tao 的纯色 GDI 背景画刷，避免 DWM 材质被底刷遮挡或反白。
    let _ = win.set_background_color(Some(Color(0, 0, 0, 0)));
    let _ = win.as_ref().window().set_background_color(None);
    let mut builder = EffectsBuilder::new().effect(effect);
    if matches!(effect, Effect::Acrylic) {
        builder = builder.color(if matches!(win_theme, Theme::Dark) { Color(12, 16, 23, 185) } else { Color(248, 250, 252, 200) });
    }
    if win.set_effects(Some(builder.build())).is_err() { set_solid_bg(win, solid_bg); return false; }
    true
}

/// 遍历当前全部 WebView 窗口同步主题与材质（主窗与 `jb-*` 用完整材质，子工具窗在开材质时优先用 Acrylic）。
fn apply_plan_to_all_windows(app: &AppHandle, theme: &str, effective_backdrop: BackdropKind) -> bool {
    let mut main_ok = true;
    for (label, win) in app.webview_windows() {
        if label == MAIN_WINDOW_LABEL || label.starts_with("jb-") {
            if !apply_theme_to_webview_window(&win, theme, effective_backdrop) && label == MAIN_WINDOW_LABEL {
                main_ok = false;
            }
            continue;
        }
        // 小尺寸外部工具弹窗在开材质时优先使用 Acrylic 以保证内容可读性，单窗失败不中断整体切换。
        let child_bd = if effective_backdrop == BackdropKind::None { BackdropKind::None } else { BackdropKind::Acrylic };
        if !apply_theme_to_webview_window(&win, theme, child_bd) {
            eprintln!("[jimubots-shell] WARN: 子窗口 {label} 套用材质失败，已自动回退实色");
        }
    }
    main_ok
}

/// 同步投递主题材质变更至 Tauri 主线程执行，并最多等待 2 秒返回应用是否成功。
fn dispatch_theme_apply_sync(app: &AppHandle, theme: &str, effective_backdrop: BackdropKind) -> bool {
    let (tx, rx) = mpsc::channel();
    let (handle, owned_theme) = (app.clone(), theme.to_string());
    if app.run_on_main_thread(move || { let _ = tx.send(apply_plan_to_all_windows(&handle, &owned_theme, effective_backdrop)); }).is_err() {
        return false;
    }
    rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false)
}

/// 构造 `POST /shell/theme` 的成功 `ThemeOutcome` 响应载荷。
fn theme_outcome(
    theme: String, backdrop: BackdropKind, applied: String, degraded: bool,
    changed: bool, forced: Option<String>, reason: Option<String>,
) -> ThemeOutcome {
    ThemeOutcome { ok: true, theme, backdrop, applied, degraded, changed, forced, reason }
}

/// 同步处理主题与 DWM 材质切换请求：执行幂等去重、首屏未就绪延迟挂起及失败降级回退。
fn apply_shell_theme_sync(app: &AppHandle, payload: ThemeRequestPayload) -> ThemeOutcome {
    // 1. 规范化主题名、按 Windows Build 计算材质计划，并执行幂等短路检查
    let t = payload.theme.trim().to_ascii_lowercase();
    let clean_theme = if t.is_empty() { "dark".into() } else { t };
    let plan = resolve_theme_backdrop_plan(&clean_theme, payload.backdrop, query_windows_build_number());
    let Some(state) = app.try_state::<ShellState>() else {
        return theme_outcome(clean_theme, BackdropKind::None, "fallback".into(), true, false, plan.forced, Some("state_uninitialized".into()));
    };
    let is_ready = state.theme_ready.load(Ordering::SeqCst);
    if let Ok(prev) = state.current_theme_state.lock() {
        if prev.theme == clean_theme && prev.requested_backdrop == payload.backdrop && (prev.applied_on_window || !is_ready) {
            return theme_outcome(
                prev.theme.clone(),
                if prev.applied_on_window { prev.effective_backdrop } else { BackdropKind::None },
                if prev.applied_on_window { prev.applied_label.clone() } else { "deferred".into() },
                prev.degraded, false, prev.forced.clone(), prev.reason.clone(),
            );
        }
    }


    // 2. 首屏页面未完成加载前绝不提前开透明材质，仅更新标题栏并记录挂起状态防白闪
    if !is_ready && plan.effective_backdrop != BackdropKind::None {
        let _ = dispatch_theme_apply_sync(app, &clean_theme, BackdropKind::None);
        if let Ok(mut g) = state.current_theme_state.lock() {
            *g = ShellThemeAppliedState {
                theme: clean_theme.clone(), requested_backdrop: payload.backdrop,
                effective_backdrop: plan.effective_backdrop, applied_label: plan.applied_label.clone(),
                degraded: plan.degraded, forced: plan.forced.clone(), reason: plan.reason.clone(), applied_on_window: false,
            };
        }
        return theme_outcome(clean_theme, BackdropKind::None, "deferred".into(), plan.degraded, true, plan.forced, Some("waiting_theme_ready".into()));
    }


    // 3. 在主线程立即应用目标材质、失败自动回退实色并持久化当前状态快照
    let (final_bd, final_label, final_deg, final_reason) = if dispatch_theme_apply_sync(app, &clean_theme, plan.effective_backdrop) {
        (plan.effective_backdrop, plan.applied_label, plan.degraded, plan.reason)
    } else {
        (BackdropKind::None, "fallback".into(), true, Some("dwm_apply_failed".into()))
    };
    if let Ok(mut g) = state.current_theme_state.lock() {
        *g = ShellThemeAppliedState {
            theme: clean_theme.clone(), requested_backdrop: payload.backdrop, effective_backdrop: final_bd,
            applied_label: final_label.clone(), degraded: final_deg, forced: plan.forced.clone(),
            reason: final_reason.clone(), applied_on_window: true,
        };
    }
    theme_outcome(clean_theme, final_bd, final_label, final_deg, true, plan.forced, final_reason)
}

/// 由 Tauri 托管的壳子全局运行时状态。
pub struct ShellState {
    pub config: ShellConfig,
    pub supervisor: Arc<BackendSupervisor>,
    pub port_cell: Arc<AtomicU16>,
    pub init_script: String,
    pub allow_exit: AtomicBool,
    pub shutdown_started: AtomicBool,
    pub theme_ready: AtomicBool,
    pub current_theme_state: Mutex<ShellThemeAppliedState>,
    pub tray_programs: Mutex<HashMap<String, ProgramItem>>,
    pub last_tray_signature: Mutex<String>,
    pub last_window_title: Mutex<Option<String>>,
    pub last_hot_update_applied_seq: AtomicU64,
    pub control_api: Mutex<Option<control_api::ControlApiHandle>>,
}

/// `open_program_window` IPC 返回结果。
#[derive(Debug, Clone, Serialize)]
pub struct OpenWindowResult { pub label: String, pub title: String, pub url: String, pub reused: bool }

/// Tauri IPC 命令：触发一次即时健康与程序列表探测并返回壳子状态快照。
#[tauri::command]
async fn get_shell_status(state: State<'_, ShellState>) -> Result<SupervisorStatus, String> {
    let sup = Arc::clone(&state.supervisor);
    tauri::async_runtime::spawn_blocking(move || sup.refresh_now()).await.map_err(|e| format!("读取主服务状态异常：{e}"))
}

/// Tauri IPC 命令：经 Job Object 清理旧进程树并重启主后端服务。
#[tauri::command]
async fn restart_backend(state: State<'_, ShellState>) -> Result<SupervisorStatus, String> {
    let sup = Arc::clone(&state.supervisor);
    tauri::async_runtime::spawn_blocking(move || sup.restart_backend()).await.map_err(|e| format!("重启主服务任务异常：{e}"))?
}

/// Tauri IPC 命令：立即检查 `<dataDir>/updates/pending.json` 并执行安全试跑与热更新换版。
#[tauri::command]
async fn check_hot_update(state: State<'_, ShellState>) -> Result<SupervisorStatus, String> {
    let sup = Arc::clone(&state.supervisor);
    tauri::async_runtime::spawn_blocking(move || { sup.check_hot_update_now()?; Ok(sup.snapshot()) })
        .await.map_err(|e| format!("检查热更新任务异常：{e}"))?
}

/// Tauri IPC 命令：向主服务转发重启指定托管外部程序的请求。
#[tauri::command]
async fn restart_program(state: State<'_, ShellState>, name: String) -> Result<String, String> {
    let sup = Arc::clone(&state.supervisor);
    tauri::async_runtime::spawn_blocking(move || sup.restart_program(&name)).await.map_err(|e| format!("重启托管程序任务异常：{e}"))?
}

/// Tauri IPC 命令：校验调用窗口权限后打开或聚焦指定托管程序的独立原生窗口。
#[tauri::command]
fn open_program_window(
    webview: tauri::Webview, app: AppHandle, state: State<'_, ShellState>,
    name: String, title: String, url: String,
) -> Result<OpenWindowResult, String> {
    if !is_trusted_ipc_label(webview.label()) { return Err("当前窗口无权调用原生程序窗口命令".into()); }
    open_program_window_internal(&app, &state.config.webview2_dir_path, &name, &title, &url)
}

/// Tauri IPC 命令：校验调用窗口权限后按 URL 分类隔离策略打开原生窗口。
#[tauri::command]
async fn open_native_window(
    webview: tauri::Webview, app: AppHandle, url: String,
    title: Option<String>, name: Option<String>, kind_hint: Option<String>,
) -> Result<OpenWindowOutcome, String> {
    if !is_trusted_ipc_label(webview.label()) { return Err("当前窗口无权调用原生开窗命令".into()); }
    let payload = OpenWindowPayload { url, title, name, kind_hint };
    tauri::async_runtime::spawn_blocking(move || dispatch_native_open_sync(&app, payload))
        .await.map_err(|e| format!("原生开窗任务异常：{e}"))
}

/// 构造失败态 `OpenWindowOutcome`。
fn open_window_error(reason: impl Into<String>) -> OpenWindowOutcome {
    OpenWindowOutcome { ok: false, label: None, kind: None, url: None, reused: None, reason: Some(reason.into()) }
}

/// 构造成功态 `OpenWindowOutcome`。
fn open_window_ok(label: String, kind: NativeWindowKind, url: String, reused: bool) -> OpenWindowOutcome {
    OpenWindowOutcome { ok: true, label: Some(label), kind: Some(kind.as_str().into()), url: Some(url), reused: Some(reused), reason: None }
}

/// 取消最小化、显示并将指定 WebView 窗口置前聚焦。
fn focus_window(win: &WebviewWindow) {
    let _ = (win.unminimize(), win.show(), win.set_focus());
}

/// 在主线程安全创建或聚焦分类隔离后的 Tauri 原生窗口（支持传入运行档案的控制/试跑端口与品牌名）。
pub fn open_native_window_on_main_for_profile(
    app: &AppHandle, webview2_dir: &Path, server_port: u16, control_port: u16, trial_port: u16,
    brand_name: &str, port_cell: Option<&Arc<AtomicU16>>, init_script_opt: Option<&str>, payload: &OpenWindowPayload,
) -> OpenWindowOutcome {
    // 1. 分类并校验目标 URL，生成确定性窗口标签并复用已有同类窗口
    let (kind, normalized_url) = match classify_native_target_with_ports(&payload.url, server_port, control_port, trial_port) {
        NativeTarget::SameOrigin { url } => (NativeWindowKind::SameOrigin, url),
        NativeTarget::Loopback { url } => (NativeWindowKind::Loopback, url),
        NativeTarget::External { url } => (NativeWindowKind::External, url),
        NativeTarget::Blocked { reason } => return open_window_error(reason),
    };
    let Ok(parsed_url) = tauri::Url::parse(&normalized_url) else { return open_window_error("解析标准化 URL 失败"); };
    let label = match kind {
        NativeWindowKind::SameOrigin => build_jb_window_label(&normalized_url, payload.title.as_deref()),
        NativeWindowKind::Loopback => build_loopback_window_label(&normalized_url, payload.name.as_deref()),
        NativeWindowKind::External => build_ext_window_label(&normalized_url),
    };
    if let Some(existing) = app.get_webview_window(&label) {
        focus_window(&existing);
        return open_window_ok(label, kind, normalized_url, true);
    }


    // 2. 执行外链窗口数量上限检查、隔离 WebView2 数据目录并配置基础窗口外观
    if kind == NativeWindowKind::External && app.webview_windows().keys().filter(|k| k.starts_with("ext-")).count() >= MAX_EXT_WINDOWS {
        return open_window_error(format!("已达到外链原生窗口数量上限（最多 {MAX_EXT_WINDOWS} 个），请先关闭部分外链窗口"));
    }
    let profile_dir = if kind == NativeWindowKind::SameOrigin {
        webview2_dir.to_path_buf()
    } else {
        let d = resolve_ext_webview2_dir(webview2_dir);
        let _ = std::fs::create_dir_all(&d);
        d
    };
    let display_title = derive_window_title_with_brand(kind, &parsed_url, payload.title.as_deref(), brand_name);
    let app_for_new = app.clone();
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(parsed_url.clone()))
        .title(&display_title).decorations(true).transparent(false).background_color(STARTUP_DARK_COLOR)
        .inner_size(1280.0, 820.0).min_inner_size(760.0, 520.0).center()
        .disable_drag_drop_handler().data_directory(profile_dir).on_download(|_, _| false)
        .on_new_window(move |u, _| { dispatch_native_open_async(&app_for_new, u.to_string(), None, None); NewWindowResponse::Deny });
    if kind == NativeWindowKind::SameOrigin {
        if let Some(script) = init_script_opt { builder = builder.initialization_script(script); }
    }


    // 3. 按窗口安全分类绑定导航锁域钩子并构建原生窗口
    let app_for_nav = app.clone();
    let shared_port = port_cell.map(Arc::clone);
    builder = match kind {
        NativeWindowKind::SameOrigin => builder.on_navigation(move |u| {
            let live = shared_port.as_ref().map_or(server_port, |p| p.load(Ordering::SeqCst));
            if is_main_navigation_allowed(u, live) { return true; }
            dispatch_native_open_async(&app_for_nav, u.to_string(), None, None);
            false
        }),
        NativeWindowKind::Loopback => builder.on_navigation(move |u| {
            if is_same_origin_url(&parsed_url, u) { return true; }
            if matches!(classify_native_target_with_ports(u.as_str(), server_port, control_port, trial_port), NativeTarget::External { .. }) {
                dispatch_native_open_async(&app_for_nav, u.to_string(), None, None);
            }
            false
        }),
        NativeWindowKind::External => builder.on_navigation(move |u| {
            matches!(classify_native_target_with_ports(u.as_str(), server_port, control_port, trial_port), NativeTarget::External { .. })
        }),
    };
    if let Err(err) = builder.build() { return open_window_error(format!("创建原生窗口失败：{err}")); }
    open_window_ok(label, kind, normalized_url, false)
}

/// 在主线程安全创建或聚焦分类隔离后的 Tauri 原生窗口（`jb-*` / `prog-*` / `ext-*`）。
pub fn open_native_window_on_main(
    app: &AppHandle, webview2_dir: &Path, server_port: u16,
    port_cell: Option<&Arc<AtomicU16>>, init_script_opt: Option<&str>, payload: &OpenWindowPayload,
) -> OpenWindowOutcome {
    open_native_window_on_main_for_profile(
        app, webview2_dir, server_port, DEFAULT_SHELL_CONTROL_PORT, DEFAULT_TRIAL_PORT, "玄圭AI", port_cell, init_script_opt, payload,
    )
}

/// 从已托管的 `ShellState` 读取运行档案参数并在主线程执行原生开窗。
fn dispatch_native_open_from_app(app: &AppHandle, payload: &OpenWindowPayload) -> OpenWindowOutcome {
    let Some(s) = app.try_state::<ShellState>() else { return open_window_error("壳子运行时状态尚未初始化"); };
    open_native_window_on_main_for_profile(
        app, &s.config.webview2_dir_path, s.port_cell.load(Ordering::SeqCst),
        s.config.control_port, s.config.trial_port, &s.config.profile.app_display_name,
        Some(&s.port_cell), Some(&s.init_script), payload,
    )
}

/// 异步投递原生开窗请求至 Tauri 主线程（供导航与新窗拦截回调使用，避免重入死锁）。
fn dispatch_native_open_async(app: &AppHandle, url: String, title: Option<String>, name: Option<String>) {
    let handle = app.clone();
    let payload = OpenWindowPayload { url, title, name, kind_hint: None };
    let _ = app.run_on_main_thread(move || { let _ = dispatch_native_open_from_app(&handle, &payload); });
}

/// 同步投递原生开窗请求至 Tauri 主线程并限时 4 秒等待结构化结果返回。
fn dispatch_native_open_sync(app: &AppHandle, payload: OpenWindowPayload) -> OpenWindowOutcome {
    let (tx, rx) = mpsc::channel();
    let handle = app.clone();
    if let Err(err) = app.run_on_main_thread(move || { let _ = tx.send(dispatch_native_open_from_app(&handle, &payload)); }) {
        return open_window_error(format!("投递主线程开窗失败：{err}"));
    }
    rx.recv_timeout(Duration::from_secs(4)).unwrap_or_else(|_| open_window_error("等待主线程创建原生窗口超时"))
}

/// 统一打开或聚焦独立程序窗口（共用零 C 盘隔离目录，带导航与新窗安全拦截）。
pub fn open_program_window_internal(app: &AppHandle, webview2_dir: &Path, name: &str, title: &str, url: &str) -> Result<OpenWindowResult, String> {
    let clean_name = name.trim();
    if clean_name.is_empty() { return Err("程序名称不能为空".into()); }
    let validated_url = validate_loopback_url(url)?;
    let display_title = Some(title.trim()).filter(|s| !s.is_empty()).unwrap_or(clean_name).to_string();
    let fallback = resolve_current_shell_profile();
    let (server_port, control_port, trial_port, brand, port_cell, init_script) = app.try_state::<ShellState>().map_or(
        (fallback.default_server_port, fallback.default_control_port, fallback.default_trial_port, fallback.app_display_name, None, None),
        |s| (s.port_cell.load(Ordering::SeqCst), s.config.control_port, s.config.trial_port, s.config.profile.app_display_name.clone(), Some(Arc::clone(&s.port_cell)), Some(s.init_script.clone())),
    );
    let payload = OpenWindowPayload {
        url: validated_url.clone(), title: Some(display_title.clone()), name: Some(clean_name.into()), kind_hint: Some("program".into()),
    };
    let out = open_native_window_on_main_for_profile(app, webview2_dir, server_port, control_port, trial_port, &brand, port_cell.as_ref(), init_script.as_deref(), &payload);
    if !out.ok { return Err(out.reason.unwrap_or_else(|| "创建独立窗口失败".into())); }
    Ok(OpenWindowResult { label: out.label.unwrap_or_default(), title: display_title, url: out.url.unwrap_or(validated_url), reused: out.reused.unwrap_or(false) })
}

/// 恢复显示并置前聚焦 `"main"` 主窗口。
fn show_and_focus_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(MAIN_WINDOW_LABEL) { focus_window(&w); }
}

/// 刷新主窗口：若当前停留在冷启动页或旧端口且新端口已就绪则重新导航，否则就地执行页面重载。
fn reload_main_window(app: &AppHandle, port: u16, health_ok: bool) {
    if let Some(s) = app.try_state::<ShellState>() { s.port_cell.store(port, Ordering::SeqCst); }
    let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) else { return };
    let cur = win.url().map(|u| u.to_string()).unwrap_or_default();
    if let Some(target) = should_navigate_instead_of_reload(&cur, port, health_ok) {
        if let Ok(parsed) = tauri::Url::parse(&target) {
            if win.navigate(parsed).is_ok() { return; }
        }
    }
    if win.eval("window.location.reload()").is_err() { let _ = win.reload(); }
}

/// 读取监督器最新快照并触发主窗口刷新或重新导航。
fn trigger_reload_main_window(app: &AppHandle) {
    let (port, health_ok) = app.try_state::<ShellState>().map_or_else(
        || (resolve_current_shell_profile().default_server_port, false),
        |s| { let st = s.supervisor.snapshot(); (st.port, st.health_ok) },
    );
    reload_main_window(app, port, health_ok);
}

/// 幂等执行后端监督器与回环控制 API 停机清理（经 Job Object 清零整棵子进程树）。
fn perform_backend_and_api_shutdown(app: &AppHandle) {
    let Some(state) = app.try_state::<ShellState>() else { return };
    state.allow_exit.store(true, Ordering::SeqCst);
    if state.shutdown_started.swap(true, Ordering::SeqCst) { return; }
    if let Ok(mut g) = state.control_api.lock() {
        if let Some(mut api) = g.take() { api.stop(); }
    }
    state.supervisor.shutdown();
}

/// 销毁所有存活 WebView 窗口并正常退出 Tauri 事件循环。
fn destroy_and_exit(app: &AppHandle) {
    for (_, win) in app.webview_windows() { let _ = win.destroy(); }
    app.exit(0);
}

/// 在后台线程完成后端与控制 API 停机后回到主线程销毁窗口并退出应用（避免阻塞 UI 线程）。
fn graceful_exit_app(app: &AppHandle) {
    let handle = app.clone();
    let res = std::thread::Builder::new().name("jimubots-graceful-exit".into()).spawn(move || {
        perform_backend_and_api_shutdown(&handle);
        let h = handle.clone();
        let _ = handle.run_on_main_thread(move || destroy_and_exit(&h));
    });
    if res.is_err() { perform_backend_and_api_shutdown(app); destroy_and_exit(app); }
}

/// 按运行档案计算唯一托盘 ID（隔离实例附带可执行文件名后缀以防冲突）。
fn tray_id_for_profile(profile: &ShellProfile) -> String {
    if profile.is_isolated { format!("{TRAY_ID}-{}", profile.exe_stem) } else { TRAY_ID.into() }
}

/// 为隔离开发档（如 S8）在托盘图标右下角绘制高对比度翠绿圆点角标，方便一眼区分 `:30186` 与 `:30086`。
pub fn paint_isolated_tray_badge(rgba: &mut [u8], width: u32, height: u32) {
    if width == 0 || height == 0 || rgba.len() < (width as usize).saturating_mul(height as usize).saturating_mul(4) { return; }
    let min_dim = width.min(height) as f32;
    let (cx, cy) = (width as f32 * 0.74, height as f32 * 0.74);
    let r_in = (min_dim * 0.19).max(2.0);
    let r_out = r_in + (min_dim * 0.06).max(1.0);
    let (r_in_sq, r_out_sq) = (r_in * r_in, r_out * r_out);
    for y in 0..height {
        let dy = y as f32 + 0.5 - cy;
        for x in 0..width {
            let dx = x as f32 + 0.5 - cx;
            let d2 = dx * dx + dy * dy;
            if d2 <= r_out_sq {
                let i = ((y as usize) * (width as usize) + (x as usize)) * 4;
                rgba[i..i + 4].copy_from_slice(if d2 <= r_in_sq { &[16, 185, 129, 255] } else { &[255, 255, 255, 255] });
            }
        }
    }
}

/// 基于应用默认图标生成托盘图标（隔离档案自动叠加右下角翠绿圆点角标）。
fn build_tray_icon_for_profile(app: &AppHandle, profile: &ShellProfile) -> Option<tauri::image::Image<'static>> {
    let base = app.default_window_icon()?;
    let mut rgba = base.rgba().to_vec();
    if profile.is_isolated { paint_isolated_tray_badge(&mut rgba, base.width(), base.height()); }
    Some(tauri::image::Image::new_owned(rgba, base.width(), base.height()))
}

/// 根据监督器最新状态同步主窗口端口缓存、原生标题栏/托盘提示及热换版后自动重载。
fn sync_main_window_on_status(app: &AppHandle, status: &SupervisorStatus) {
    let Some(state) = app.try_state::<ShellState>() else { return };
    state.port_cell.store(status.port, Ordering::SeqCst);
    if let Some(next_title) = resolve_synced_window_title_for_profile(&state.config.profile, status) {
        let changed = state.last_window_title.lock().is_ok_and(|mut prev| {
            let diff = prev.as_deref() != Some(next_title.as_str());
            if diff { *prev = Some(next_title.clone()); }
            diff
        });
        if changed {
            if let Some(w) = app.get_webview_window(MAIN_WINDOW_LABEL) { let _ = w.set_title(&next_title); }
            if let Some(tray) = app.tray_by_id(&tray_id_for_profile(&state.config.profile)) { let _ = tray.set_tooltip(Some(next_title)); }
        }
    }
    let seq = status.hot_update_applied_seq;
    let prev = state.last_hot_update_applied_seq.load(Ordering::SeqCst);
    if seq > prev && state.last_hot_update_applied_seq.compare_exchange(prev, seq, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
        reload_main_window(app, status.port, status.health_ok);
    }
}

/// 切换主窗口显示/隐藏状态（托盘图标左键单击响应）。
fn toggle_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false) { let _ = w.hide(); }
        else { focus_window(&w); }
    }
}

/// 构建完整系统托盘右键菜单，并输出动态托管程序菜单项 ID 到 `ProgramItem` 的映射表。
fn build_tray_menu(
    app: &AppHandle, app_name: &str, programs: &[ProgramItem], hot_label: &str, map_out: &mut HashMap<String, ProgramItem>,
) -> tauri::Result<Menu<tauri::Wry>> {
    map_out.clear();
    let item = |id: &str, text: String, enabled: bool| MenuItem::with_id(app, id, text, enabled, None::<&str>);
    let open_main = item(MENU_OPEN_MAIN, format!("打开 {app_name} 主窗口"), true)?;
    let open_ctlist = item(MENU_OPEN_CTLIST, format!("打开 {app_name} 内容任务清单 (CTList)"), true)?;
    let reload_main = item(MENU_RELOAD_MAIN, "刷新界面".into(), true)?;
    let (sep1, sep2, sep3) = (PredefinedMenuItem::separator(app)?, PredefinedMenuItem::separator(app)?, PredefinedMenuItem::separator(app)?);
    let hot_status = item(MENU_HOT_UPDATE_STATUS, hot_label.into(), false)?;
    let check_upd = item(MENU_CHECK_HOT_UPDATE, "检查热更新".into(), true)?;
    let restart_btn = item(MENU_RESTART_BACKEND, "重启后端服务".into(), true)?;
    let quit_btn = item(MENU_QUIT_APP, format!("彻底退出 {app_name}"), true)?;

    let mut prog_items = Vec::with_capacity(programs.len());
    for prog in programs {
        let id = format!("{MENU_PROG_PREFIX}{}", prog.name);
        let action = dispatch_window_mode(prog.window_mode);
        let tag = match action {
            ProgramDispatchAction::OpenDetachedWindow => "独立窗口",
            ProgramDispatchAction::FocusMainEmbedded => "主窗口",
            ProgramDispatchAction::OpenStandaloneWindow => "原生窗口",
        };
        let enabled = prog.url.is_some() || action == ProgramDispatchAction::FocusMainEmbedded;
        prog_items.push(item(&id, format!("{} [{} · {}]", prog.title, prog.state, tag), enabled)?);
        map_out.insert(id, prog.clone());
    }
    let empty_item = prog_items.is_empty().then(|| item(MENU_NO_PROGRAMS, "暂无托管外部服务".into(), false)).transpose()?;
    let mut refs: Vec<&dyn IsMenuItem<tauri::Wry>> = vec![&open_main, &open_ctlist, &reload_main, &sep1];
    if let Some(ref empty) = empty_item { refs.push(empty); } else { refs.extend(prog_items.iter().map(|i| i as &dyn IsMenuItem<tauri::Wry>)); }
    refs.extend([&sep2 as &dyn IsMenuItem<tauri::Wry>, &hot_status, &check_upd, &sep3, &restart_btn, &quit_btn]);
    Menu::with_items(app, &refs)
}

/// 仅当热更新文案或托管程序列表签名变化时重建并刷新托盘菜单，避免高频无意义刷新。
fn update_tray_menu_if_changed(app: &AppHandle, programs: &[ProgramItem], hot_update_label: &str) {
    let Some(state) = app.try_state::<ShellState>() else { return };
    let next_sig = format!("{hot_update_label}\n{}", serde_json::to_string(programs).unwrap_or_default());
    if !state.last_tray_signature.lock().map_or(true, |prev| *prev != next_sig) { return; }
    let mut new_map = HashMap::new();
    if let Ok(menu) = build_tray_menu(app, &state.config.profile.app_display_name, programs, hot_update_label, &mut new_map) {
        if let Ok(mut g) = state.tray_programs.lock() { *g = new_map; }
        if let Ok(mut g) = state.last_tray_signature.lock() { *g = next_sig; }
        if let Some(tray) = app.tray_by_id(&tray_id_for_profile(&state.config.profile)) { let _ = tray.set_menu(Some(menu)); }
    }
}

/// 处理托盘菜单中动态托管程序条目的点击事件（拆出独立原生窗口或聚焦主窗内嵌视图）。
fn handle_tray_program_click(app: &AppHandle, menu_id: &str) {
    let Some(state) = app.try_state::<ShellState>() else { return };
    let Some(prog) = state.tray_programs.lock().ok().and_then(|m| m.get(menu_id).cloned()) else { return };
    match dispatch_window_mode(prog.window_mode) {
        ProgramDispatchAction::OpenDetachedWindow | ProgramDispatchAction::OpenStandaloneWindow => {
            if let Some(url) = prog.url.as_deref() {
                let _ = open_program_window_internal(app, &state.config.webview2_dir_path, &prog.name, &prog.title, url);
            }
        }
        ProgramDispatchAction::FocusMainEmbedded => { show_and_focus_main(app); let _ = app.emit("shell://focus-program", &prog.name); }
    }
}

/// 初始化系统托盘图标与右键菜单事件处理，并安排延迟 1.5 秒托盘可见性自愈复核。
fn setup_tray(app: &tauri::App, profile: &ShellProfile, log_path: Option<&Path>) -> tauri::Result<()> {
    // 1. 构建初始托盘右键菜单与档案专属托盘标识
    let mut initial_map = HashMap::new();
    let menu = build_tray_menu(app.handle(), &profile.app_display_name, &[], "热更新状态：待命（监听 updates/）", &mut initial_map)?;
    let tray_id = tray_id_for_profile(profile);


    // 2. 绑定菜单点击分派与左键切换主窗口事件，并创建托盘图标实例
    let mut builder = TrayIconBuilder::with_id(tray_id.clone())
        .tooltip(initial_main_window_title_for_profile(profile))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_OPEN_MAIN => show_and_focus_main(app),
            MENU_OPEN_CTLIST => if let Some(s) = app.try_state::<ShellState>() {
                let port = s.port_cell.load(Ordering::SeqCst);
                let payload = OpenWindowPayload {
                    url: format!("http://{LOOPBACK_HOST}:{port}/ctlist/"),
                    title: Some(format!("{} 内容任务清单 (CTList)", s.config.profile.app_display_name)),
                    name: Some("ctlist".into()), kind_hint: Some("same_origin".into()),
                };
                let _ = dispatch_native_open_from_app(app, &payload);
            },
            MENU_RELOAD_MAIN => { show_and_focus_main(app); trigger_reload_main_window(app); }
            MENU_CHECK_HOT_UPDATE => if let Some(s) = app.try_state::<ShellState>() {
                let sup = Arc::clone(&s.supervisor);
                std::thread::spawn(move || { let _ = sup.check_hot_update_now(); });
            },
            MENU_RESTART_BACKEND => if let Some(s) = app.try_state::<ShellState>() {
                let sup = Arc::clone(&s.supervisor);
                std::thread::spawn(move || { let _ = sup.restart_backend(); });
            },
            MENU_QUIT_APP => graceful_exit_app(app),
            id if id.starts_with(MENU_PROG_PREFIX) => handle_tray_program_click(app, id),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                toggle_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = build_tray_icon_for_profile(app.handle(), profile) { builder = builder.icon(icon); }
    let tray = builder.build(app)?;


    // 3. 记录初始化日志并异步延迟 1.5 秒复核托盘矩形，缺失时主动补设可见与图标
    if let Some(path) = log_path {
        control_api::append_control_log(path, &format!("[jimubots-shell] 托盘初始化完成 id={tray_id} rect={:?}", tray.rect().ok().flatten()));
    }
    let (vh, vtid, vprof, vlp) = (app.handle().clone(), tray_id, profile.clone(), log_path.map(Path::to_path_buf));
    let _ = std::thread::Builder::new().name("jimubots-tray-verify".into()).spawn(move || {
        std::thread::sleep(Duration::from_millis(1500));
        let mh = vh.clone();
        let _ = vh.run_on_main_thread(move || {
            let msg = match mh.tray_by_id(&vtid) {
                None => format!("[jimubots-shell] 托盘复核 id={vtid} rect=None (missing tray handle)"),
                Some(t) => {
                    let mut rect = t.rect().ok().flatten();
                    if rect.is_none() {
                        let _ = t.set_visible(true);
                        if let Some(icon) = build_tray_icon_for_profile(&mh, &vprof) { let _ = t.set_icon(Some(icon)); }
                        rect = t.rect().ok().flatten();
                    }
                    format!("[jimubots-shell] 托盘复核 id={vtid} rect={rect:?}")
                }
            };
            if let Some(ref p) = vlp { control_api::append_control_log(p, &msg); }
        });
    });
    Ok(())
}

/// Windows 单实例互斥锁：同一份 `data_dir` 只允许运行一个壳子实例，重复双击直接唤起现有主窗口。
#[cfg(windows)]
#[allow(dead_code)]
struct SingleInstanceGuard(Option<std::os::windows::io::OwnedHandle>);

/// 非 Windows 平台下的单实例守卫空占位结构。
#[cfg(not(windows))]
struct SingleInstanceGuard;

/// 将 UTF-8 字符串编码为以 NUL 结尾的 UTF-16 宽字符缓冲区（供 Win32 W 系列 API 使用）。
#[cfg(windows)]
fn encode_wide_z(text: &str) -> Vec<u16> { text.encode_utf16().chain(std::iter::once(0)).collect() }

/// `EnumWindows` 回调查找同档案既有主窗口句柄的上下文状态。
#[cfg(windows)]
struct EnumMainHwndSearch<'a> { prefix: String, legacy_prefix: Option<&'a str>, found: windows_sys::Win32::Foundation::HWND }

/// 通过精确标题匹配与顶层窗口前缀枚举定位同档案已运行实例的主窗口句柄。
#[cfg(windows)]
fn find_existing_main_hwnd(initial_title: &str, profile: &ShellProfile) -> windows_sys::Win32::Foundation::HWND {
    use windows_sys::core::BOOL;
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, FindWindowW, GetWindowTextW};
    let title_w = encode_wide_z(initial_title);
    let exact = unsafe { FindWindowW(std::ptr::null(), title_w.as_ptr()) };
    if !exact.is_null() { return exact; }

    /// Win32 `EnumWindows` 回调：按运行档案标题前缀匹配已运行主窗口并在命中后中止枚举。
    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let Some(search) = (lparam as *mut EnumMainHwndSearch<'_>).as_mut() else { return 0 };
        let mut buf = [0u16; 256];
        let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if len > 0 {
            let text = String::from_utf16_lossy(&buf[..len as usize]);
            if text.starts_with(&search.prefix) || search.legacy_prefix.is_some_and(|p| text.starts_with(p)) {
                search.found = hwnd;
                return 0;
            }
        }
        1
    }
    let mut search = EnumMainHwndSearch {
        prefix: format!("{} V", profile.app_display_name),
        legacy_prefix: (!profile.is_isolated).then_some("JimuBots v"),
        found: std::ptr::null_mut(),
    };
    unsafe { EnumWindows(Some(enum_proc), (&mut search as *mut EnumMainHwndSearch<'_>) as LPARAM); }
    search.found
}

/// 获取按运行档案与数据目录隔离的单实例互斥锁；若已有实例运行则唤醒其主窗口并返回 `None`。
fn acquire_single_instance_lock(profile: &ShellProfile, data_dir: &Path) -> Option<SingleInstanceGuard> {
    #[cfg(windows)]
    {
        use std::os::windows::io::{FromRawHandle, OwnedHandle};
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
        use windows_sys::Win32::System::Threading::CreateMutexW;
        use windows_sys::Win32::UI::WindowsAndMessaging::{SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW};
        let mutex_name = encode_wide_z(&build_single_instance_mutex_name(profile, data_dir));
        let handle = unsafe { CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr()) };
        if handle.is_null() { return Some(SingleInstanceGuard(None)); }
        let already = unsafe { GetLastError() == ERROR_ALREADY_EXISTS };
        let owned = unsafe { OwnedHandle::from_raw_handle(handle) };
        if already {
            let hwnd = find_existing_main_hwnd(&initial_main_window_title_for_profile(profile), profile);
            if !hwnd.is_null() {
                unsafe { ShowWindow(hwnd, SW_SHOW); ShowWindow(hwnd, SW_RESTORE); SetForegroundWindow(hwnd); }
            }
            return None;
        }
        Some(SingleInstanceGuard(Some(owned)))
    }
    #[cfg(not(windows))]
    { let _ = (profile, data_dir); Some(SingleInstanceGuard) }
}

/// 启动 JimuBots Tauri v2 极简桌面壳子。
pub fn run(config: ShellConfig) {
    // 1. 安装崩溃日志 panic hook、获取单实例互斥锁并绑定外层 Job Object
    let crash_log_dir = config.log_file_path.parent().map_or_else(|| config.data_dir_path.join("logs"), Path::to_path_buf);
    crash_log::install_panic_hook(crash_log_dir);
    let Some(_instance_guard) = acquire_single_instance_lock(&config.profile, &config.data_dir_path) else { return };
    let _outer_job = ProcessJob::attach_current_process().ok();

    let (webview2_dir, tray_only) = (config.webview2_dir_path.clone(), config.tray_only);
    let initial_title = initial_main_window_title_for_profile(&config.profile);
    let initial_server_url = format!("http://{LOOPBACK_HOST}:{}", config.port);
    let init_script = build_init_script_with_profile(&initial_server_url, SHELL_VERSION, config.control_port, &config.profile);
    let port_cell = Arc::new(AtomicU16::new(config.port));
    let profile_for_tray = config.profile.clone();


    // 2. 构建 Tauri 应用并在 setup 阶段创建零 C 盘主窗口、首帧显窗兜底与关窗收起托盘拦截
    let app = tauri::Builder::default()
        .setup(move |app| {
            // 双锁 WebView2 数据目录至 `<dataDir>\cache\webview2\`，绝不写入 `C:\`。
            // 保留系统原生标题栏与最小化/最大化/关闭按钮 + 合理居中尺寸 + 隐身加载首帧完成再显窗，彻底杜绝冷启动白闪。
            let (port_for_nav, app_for_nav, app_for_new) = (Arc::clone(&port_cell), app.handle().clone(), app.handle().clone());
            let first_shown = Arc::new(AtomicBool::new(tray_only));
            let (shown_load, shown_timer) = (Arc::clone(&first_shown), Arc::clone(&first_shown));

            let main_window = WebviewWindowBuilder::new(app, MAIN_WINDOW_LABEL, WebviewUrl::App("index.html".into()))
                .title(&initial_title).decorations(true).transparent(false).inner_size(1360.0, 860.0)
                .center().shadow(true).background_color(STARTUP_DARK_COLOR).visible(false)
                .min_inner_size(720.0, 480.0).initialization_script(&init_script)
                .disable_drag_drop_handler().data_directory(webview2_dir)
                .on_navigation(move |url| {
                    if is_main_navigation_allowed(url, port_for_nav.load(Ordering::SeqCst)) { return true; }
                    dispatch_native_open_async(&app_for_nav, url.to_string(), None, None);
                    false
                })
                .on_new_window(move |url, _| { dispatch_native_open_async(&app_for_new, url.to_string(), None, None); NewWindowResponse::Deny })
                .on_download(|_, _| false)
                .on_page_load(move |window, payload| if matches!(payload.event(), PageLoadEvent::Finished) {
                    if !tray_only && !shown_load.swap(true, Ordering::SeqCst) { let _ = (window.show(), window.set_focus()); }
                    let handle = window.app_handle();
                    let pending = handle.try_state::<ShellState>().and_then(|state| {
                        state.theme_ready.store(true, Ordering::SeqCst);
                        state.current_theme_state.lock().ok().and_then(|mut g| {
                            if !g.applied_on_window && g.effective_backdrop != BackdropKind::None {
                                g.applied_on_window = true;
                                Some((g.theme.clone(), g.effective_backdrop))
                            } else { None }
                        })
                    });
                    if let Some((t, bd)) = pending { apply_plan_to_all_windows(handle, &t, bd); }
                    let _ = handle.emit("shell://theme-ready", true);
                })
                .build()?;

            if !tray_only {
                let fallback_app = app.handle().clone();
                let _ = std::thread::Builder::new().name("jimubots-first-show".into()).spawn(move || {
                    std::thread::sleep(Duration::from_millis(1500));
                    if !shown_timer.swap(true, Ordering::SeqCst) {
                        let h = fallback_app.clone();
                        let _ = fallback_app.run_on_main_thread(move || {
                            if let Some(w) = h.get_webview_window(MAIN_WINDOW_LABEL) { let _ = (w.show(), w.set_focus()); }
                        });
                    }
                });
            }

            let app_for_close = app.handle().clone();
            main_window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if !app_for_close.try_state::<ShellState>().is_some_and(|s| s.allow_exit.load(Ordering::SeqCst)) {
                        api.prevent_close();
                        if let Some(w) = app_for_close.get_webview_window(MAIN_WINDOW_LABEL) { let _ = w.hide(); }
                    }
                }
            });


            // 3. 初始化系统托盘并拉起后台主服务监督线程（自动同步状态与热换版事件）
            let control_log_path = config.log_file_path.parent().map(|d| d.join("shell-control.log"));
            setup_tray(app, &profile_for_tray, control_log_path.as_deref())?;

            let (app_progs, app_status) = (app.handle().clone(), app.handle().clone());
            let supervisor = BackendSupervisor::start(
                config.clone(),
                Box::new(move |programs| {
                    let h = app_progs.clone();
                    let _ = app_progs.run_on_main_thread(move || {
                        let label = h.try_state::<ShellState>().map_or_else(|| "热更新状态：待命（监听 updates/）".into(), |s| s.supervisor.hot_update_tray_label());
                        update_tray_menu_if_changed(&h, &programs, &label);
                    });
                }),
                Box::new(move |status| {
                    let _ = app_status.emit("shell://status-updated", &status);
                    let (h, label) = (app_status.clone(), format_hot_update_tray_label(&status));
                    let _ = app_status.run_on_main_thread(move || {
                        update_tray_menu_if_changed(&h, &status.programs, &label);
                        sync_main_window_on_status(&h, &status);
                    });
                }),
            );


            // 4. 挂载全局 ShellState 并启动本机回环控制 API 服务
            let control_port = config.control_port;
            let sup_health = Arc::clone(&supervisor);
            let (a_reload, a_shut, a_open, a_theme, a_attn) = (
                app.handle().clone(), app.handle().clone(), app.handle().clone(), app.handle().clone(), app.handle().clone(),
            );
            app.manage(ShellState {
                config, supervisor, port_cell, init_script,
                allow_exit: AtomicBool::new(false), shutdown_started: AtomicBool::new(false), theme_ready: AtomicBool::new(false),
                current_theme_state: Mutex::new(ShellThemeAppliedState::default()),
                tray_programs: Mutex::new(HashMap::new()), last_tray_signature: Mutex::new(String::new()),
                last_window_title: Mutex::new(None), last_hot_update_applied_seq: AtomicU64::new(0), control_api: Mutex::new(None),
            });

            let control_handle = control_api::start_control_api(
                control_port,
                control_api::ControlCallbacks {
                    shell_version: SHELL_VERSION.into(),
                    server_port: Arc::new(move || sup_health.snapshot().port),
                    on_reload: Arc::new(move || { let h = a_reload.clone(); let _ = a_reload.run_on_main_thread(move || trigger_reload_main_window(&h)); }),
                    on_shutdown: Arc::new(move || graceful_exit_app(&a_shut)),
                    on_notify: Arc::new(dispatch_desktop_notification),
                    on_attention: Arc::new(move || attention::request_main_window_attention(&a_attn).flashed),
                    on_open_window: Arc::new(move |p| dispatch_native_open_sync(&a_open, p)),
                    on_theme: Arc::new(move |p| apply_shell_theme_sync(&a_theme, p)),
                },
                control_log_path.as_deref(),
            );
            if let Some(s) = app.try_state::<ShellState>() {
                if let Ok(mut g) = s.control_api.lock() { *g = control_handle; }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_shell_status, restart_backend, check_hot_update, restart_program, open_program_window, open_native_window,
        ])
        .build(tauri::generate_context!())
        .expect("构建 JimuBots Tauri 应用失败");


    // 5. 运行 Tauri 主事件循环，拦截非主动退出并兜底清理子进程树
    app.run(|app, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            if !app.try_state::<ShellState>().is_some_and(|s| s.allow_exit.load(Ordering::SeqCst)) && code.is_none() { api.prevent_exit(); }
        }
        RunEvent::Exit => perform_backend_and_api_shutdown(app),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { has_visible_windows, .. } => if !has_visible_windows { show_and_focus_main(app); },
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::{parse_shell_version_from_json, resolve_shell_profile, PortablePaths};

    fn sample_status(health_ok: bool, backend_version: Option<&str>) -> SupervisorStatus {
        SupervisorStatus {
            shell_version: SHELL_VERSION.into(), state: if health_ok { "ready" } else { "starting" }.into(),
            port: 30186, base_url: "http://127.0.0.1:30186".into(), launch_mode: "binary".into(),
            backend_path: "jimubots-server.exe".into(), backend_pid: Some(1234), managed_by_shell: true,
            health_ok, backend_version: backend_version.map(str::to_string), backend_engine: Some("fastify".into()),
            programs_available: false, programs: Vec::new(), hot_update_state: "idle".into(),
            hot_update_message: None, hot_update_version: None, hot_update_build_id: None,
            hot_update_applied_seq: 0, last_error: None,
            paths: PortablePaths {
                exe_dir: ".".into(), data_dir: "./jimubotsData".into(), updates_dir: "./jimubotsData/updates".into(),
                config_path: "./jimubotsData/config.yaml".into(), webview2_dir: "./jimubotsData/cache/webview2".into(),
                tmp_dir: "./jimubotsData/cache/tmp".into(), xdg_cache_dir: "./jimubotsData/cache/xdg/cache".into(),
                xdg_data_dir: "./jimubotsData/cache/xdg/data".into(), xdg_config_dir: "./jimubotsData/cache/xdg/config".into(),
                log_file: "./jimubotsData/logs/shell-backend.log".into(), zero_c_drive_verified: true, zero_c_drive_warnings: Vec::new(),
            },
        }
    }

    #[test]
    fn titles_init_script_reload_and_tray_badge_cover_legacy_and_isolated_profiles() {
        let expected = parse_shell_version_from_json(include_str!(concat!(env!("OUT_DIR"), "/version_snapshot.json")));
        assert_eq!((SHELL_VERSION, initial_main_window_title(), MAIN_WINDOW_LABEL, MENU_RELOAD_MAIN), (expected.as_str(), format!("玄圭AI V{expected}"), "main", "reload_main"));

        let script = build_init_script("http://127.0.0.1:30186", "0.8.001");
        for needle in [r#"window.__JIMUBOTS_SERVER__ = "http://127.0.0.1:30186";"#, r#"window.__JIMUBOTS_SHELL_VERSION__ = "0.8.001";"#, "window.__JIMUBOTS_SHELL_CONTROL_PORT__ = 30185;"] {
            assert!(script.contains(needle));
        }

        for (ok, ver, exp) in [
            (false, Some("0.8.001"), None), (true, None, None), (true, Some("  "), None),
            (true, Some("0.8.001"), Some("玄圭AI V0.8.001")), (true, Some("v0.8.002"), Some("玄圭AI V0.8.002")),
        ] {
            assert_eq!(resolve_synced_window_title(&sample_status(ok, ver)).as_deref(), exp);
        }

        for (url, port, ok, exp) in [
            ("http://127.0.0.1:30186/#/chat", 30186, true, None), ("http://localhost:30186/", 30186, true, None),
            ("http://tauri.localhost/index.html", 30186, true, Some("http://127.0.0.1:30186/")),
            ("http://127.0.0.1:30186/", 30188, true, Some("http://127.0.0.1:30188/")),
            ("http://tauri.localhost/index.html", 30186, false, None),
        ] {
            assert_eq!(should_navigate_instead_of_reload(url, port, ok).as_deref(), exp);
        }

        let (legacy, s8, p28) = (resolve_shell_profile("jimubots"), resolve_shell_profile("jimubotsS8"), resolve_shell_profile("jimubots28"));
        assert_eq!(initial_main_window_title_for_profile(&s8), format!("玄圭AI S8 V{SHELL_VERSION}"));
        assert_eq!(initial_main_window_title_for_profile(&p28), format!("玄圭AI 28 V{SHELL_VERSION}"));
        assert_eq!(resolve_synced_window_title_for_profile(&s8, &sample_status(true, Some("0.8.047"))).as_deref(), Some("玄圭AI S8 V0.8.047"));
        assert_eq!(resolve_synced_window_title_for_profile(&legacy, &sample_status(true, Some("0.8.047"))).as_deref(), Some("玄圭AI V0.8.047"));
        let s8_script = build_init_script_with_profile("http://127.0.0.1:30086", "0.8.003", 30085, &s8);
        for needle in [r#"window.__JIMUBOTS_SERVER__ = "http://127.0.0.1:30086";"#, "window.__JIMUBOTS_SHELL_CONTROL_PORT__ = 30085;", r#"window.__JIMUBOTS_APP_NAME__ = "玄圭AI S8";"#] {
            assert!(s8_script.contains(needle));
        }
        assert_eq!((tray_id_for_profile(&legacy).as_str(), tray_id_for_profile(&s8).as_str()), ("jimubots-tray", "jimubots-tray-jimubotsS8"));
        let mut rgba = vec![0u8; 32 * 32 * 4];
        paint_isolated_tray_badge(&mut rgba, 32, 32);
        let corner = (24 * 32 + 24) * 4;
        assert_eq!((&rgba[corner..corner + 4], &rgba[0..4]), (&[16u8, 185, 129, 255][..], &[0u8, 0, 0, 0][..]));
    }

    #[test]
    fn theme_backdrop_plan_and_window_chrome_cover_all_os_and_themes() {
        // 1. Win11 22H2+ (build >= 22621): 原生支持 Mica / Acrylic / Tabbed
        // 2. Win11 21H2 (22000~22620): Tabbed 自动降级为 Mica
        // 3. Win10 1809+ (17763~21999): Mica / Tabbed 降级为 Acrylic (win10_fallback)
        // 4. 更老版本或非 Windows：优雅降级为实色 none + fallback
        // 5. Claude 暖纸色与绿豆沙护眼强制覆盖为不透明实色 none + forced="opaque_theme"
        for (theme, req, build, exp_bd, exp_label, exp_deg, exp_forced) in [
            ("dark", BackdropKind::Mica, Some(22621), BackdropKind::Mica, "mica", false, None),
            ("pure-white", BackdropKind::Tabbed, Some(26100), BackdropKind::Tabbed, "tabbed", false, None),
            ("dark", BackdropKind::Tabbed, Some(22000), BackdropKind::Mica, "mica", true, None),
            ("dark", BackdropKind::Mica, Some(19045), BackdropKind::Acrylic, "win10_fallback", true, None),
            ("dark", BackdropKind::Acrylic, Some(19045), BackdropKind::Acrylic, "acrylic", false, None),
            ("dark", BackdropKind::Mica, Some(10240), BackdropKind::None, "fallback", true, None),
            ("dark", BackdropKind::Acrylic, None, BackdropKind::None, "fallback", true, None),
            ("claude-warm", BackdropKind::Mica, Some(22631), BackdropKind::None, "none", true, Some("opaque_theme")),
            ("eyecare-green", BackdropKind::Acrylic, Some(22631), BackdropKind::None, "none", true, Some("opaque_theme")),
            ("eyecare-green", BackdropKind::None, Some(22631), BackdropKind::None, "none", false, None),
        ] {
            let p = resolve_theme_backdrop_plan(theme, req, build);
            assert_eq!((p.effective_backdrop, p.applied_label.as_str(), p.degraded, p.forced.as_deref()), (exp_bd, exp_label, exp_deg, exp_forced));
        }

        assert_eq!(STARTUP_DARK_COLOR, Color(10, 12, 16, 255));
        for (theme, exp) in [
            ("dark", (Theme::Dark, Color(10, 12, 16, 255))),
            ("claude-warm", (Theme::Light, Color(245, 240, 230, 255))),
            ("eyecare-green", (Theme::Light, Color(199, 237, 204, 255))),
            ("pure-white", (Theme::Light, Color(255, 255, 255, 255))),
            ("light", (Theme::Light, Color(255, 255, 255, 255))),
        ] {
            assert_eq!(theme_window_chrome(theme), exp);
        }
    }
}
