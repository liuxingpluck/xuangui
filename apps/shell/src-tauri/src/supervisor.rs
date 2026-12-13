//! JimuBots 极简系统监督器（壳子版本号由仓根 `version.json` 唯一真相源注入）：
//! 1. 解析命令行与同级 `jimubotsData/config.yaml`（`--data` / `--port` / `--tray`）；
//! 2. 锁定零 C 盘 WebView2 与临时缓存目录；
//! 3. 优先拉起同级 `jimubots-server.exe`（开发态回退 `bun src/Main.ts serve --data ...`），绑定 Windows Job Object；
//! 4. 仅通过 `127.0.0.1` 回环检查 `/api/health` 与 `/api/programs`，支持 `:30189` 安全试跑热换版与标题/界面同步。

use std::ffi::{OsStr, OsString};
use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::control_api::is_allowed_loopback_host;
use crate::job::{apply_no_window_flag, JobChild};
use crate::native_window::{fnv1a_32, sanitize_label_slug};

/// 未提供有效 `version.json` 时的默认壳子展示版本号。
pub const DEFAULT_SHELL_VERSION: &str = "1.001";
/// 当前 JimuBots 壳子对外展示版本号（编译期由 `build.rs` 从仓根 `version.json` 读取 `shellVersion` 注入）。
pub const SHELL_VERSION: &str = env!("JIMUBOTS_SHELL_VERSION");
/// JimuBots 桌面壳子本机回环控制 API 默认端口（独立端口段 30185~30189）。
pub const DEFAULT_SHELL_CONTROL_PORT: u16 = 30185;
/// JimuBots 主服务默认端口（独立端口段 30185~30189）。
pub const DEFAULT_SERVER_PORT: u16 = 30186;
/// JimuBots 热更新试跑专属端口（`shell_trial`，绝不碰撞 30186）。
pub const DEFAULT_TRIAL_PORT: u16 = 30189;
/// 默认同级数据目录名。
pub const DEFAULT_DATA_DIR_NAME: &str = "jimubotsData";
/// 独立隔离版本（S8 / 28 等）桌面壳子本机回环控制 API 默认端口（独立端口段 30085~30089）。
pub const ISOLATED_SHELL_CONTROL_PORT: u16 = 30085;
/// 独立隔离版本主服务默认端口（独立端口段 30085~30089）。
pub const ISOLATED_SERVER_PORT: u16 = 30086;
/// 独立隔离版本热更新试跑专属端口（绝不碰撞 30086 / 30186）。
pub const ISOLATED_TRIAL_PORT: u16 = 30089;
/// 独立隔离版本默认同级数据目录名。
pub const ISOLATED_DATA_DIR_NAME: &str = "jimubotsDataS8";
/// 唯一允许访问的本机回环地址，避免触发 Windows 防火墙弹窗。
pub const LOOPBACK_HOST: &str = "127.0.0.1";

const CONFIG_FILE_NAME: &str = "config.yaml";
const CONFIG_EXAMPLE_FILE_NAME: &str = "config.example.yaml";
const HEALTH_PATH: &str = "/api/health";
const PROGRAMS_PATH: &str = "/api/programs";
const BACKEND_EXE_STEM: &str = "jimubots-server";
const UPDATES_DIR_NAME: &str = "updates";
const PENDING_MANIFEST_FILE: &str = "pending.json";
const FAILED_MANIFEST_FILE: &str = "failed.json";
const LAST_ERROR_FILE: &str = "last-error.txt";
const HOT_UPDATE_SCAN_INTERVAL: Duration = Duration::from_millis(2500);
const HOT_UPDATE_TRIAL_TIMEOUT: Duration = Duration::from_secs(10);
const HOT_UPDATE_READY_TIMEOUT: Duration = Duration::from_secs(10);

/// 从仓根 `version.json` 文本中解析 `shellVersion`（缺失、空串或格式非法时回退 `DEFAULT_SHELL_VERSION`）。
pub fn parse_shell_version_from_json(raw_json: &str) -> String {
    serde_json::from_str::<Value>(raw_json.trim_start_matches('\u{feff}'))
        .ok()
        .and_then(|root| root.get("shellVersion")?.as_str().map(str::to_string))
        .and_then(|raw| {
            let n = raw.trim().trim_start_matches(['v', 'V']).trim();
            (!n.is_empty() && !n.chars().any(char::is_control)).then(|| n.to_string())
        })
        .unwrap_or_else(|| DEFAULT_SHELL_VERSION.into())
}

/// 按运行档案统一格式化桌面原生窗口与托盘标题文本（如 `积木AI V<version>` 或 `积木AI S8 V<version>`）。
pub fn format_window_title_for_profile(profile: &ShellProfile, version: &str) -> String {
    let norm = version.trim().trim_start_matches(['v', 'V']).trim();
    format!("{} V{}", profile.app_display_name, if norm.is_empty() { SHELL_VERSION } else { norm })
}

/// 统一格式化桌面原生窗口与托盘标题文本（`积木AI V<version>`）。
pub fn format_window_title(version: &str) -> String { format_window_title_for_profile(&ShellProfile::legacy(), version) }

/// 按当前可执行文件 stem 自动推导的桌面壳子运行档案（隔离线上 `:30186` 与独立 S8 / 28 `:30086`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellProfile {
    pub exe_stem: String, pub is_isolated: bool, pub instance_tag: Option<String>,
    pub app_display_name: String, pub backend_exe_stem: String, pub default_runtime_dir: String,
    pub default_data_dir: String, pub default_server_port: u16, pub default_control_port: u16,
    pub default_trial_port: u16, pub mutex_prefix: String,
}

impl ShellProfile {
    /// 返回传统线上默认档案（`jimubots.exe` / `:30186` / `jimubotsData`）。
    pub fn legacy() -> Self {
        Self {
            exe_stem: "jimubots".into(), is_isolated: false, instance_tag: None,
            app_display_name: "玄圭AI".into(), backend_exe_stem: BACKEND_EXE_STEM.into(),
            default_runtime_dir: "runtime".into(), default_data_dir: DEFAULT_DATA_DIR_NAME.into(),
            default_server_port: DEFAULT_SERVER_PORT, default_control_port: DEFAULT_SHELL_CONTROL_PORT,
            default_trial_port: DEFAULT_TRIAL_PORT, mutex_prefix: "Local\\JimuBotsShell_v08".into(),
        }
    }

    /// 返回当前平台对应的后端可执行文件名（如 `jimubots-server.exe` 或 `jimubotsS8-server.exe`）。
    pub fn backend_binary_name(&self) -> String { expected_backend_binary_name_for_stem(&self.backend_exe_stem) }
}

/// 判断可执行文件名 stem 是否属于 Cargo 单元测试宿主产物（避免误判为隔离运行档案）。
fn is_cargo_test_runner_stem(lower_stem: &str) -> bool {
    lower_stem == "jimubots_shell_lib"
        || lower_stem.starts_with("jimubots_shell_lib-")
        || lower_stem.strip_prefix("jimubots-").is_some_and(|r| r.len() == 16 && r.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// 根据可执行文件 stem 推导运行档案：
/// - 裸 `jimubots` 或开发测试默认（含 Cargo test runner）：100% 保持线上 `:30186` / `jimubotsData` / `jimubots-server`；
/// - 带后缀 `jimubots*`（如 `jimubotsS8`、`jimubots28`）：自动切换 `<stem>-server`、`jimubotsDataS8`、`30086/30085/30089` 与独立互斥锁前缀。
pub fn resolve_shell_profile(exe_stem: &str) -> ShellProfile {
    let trimmed = exe_stem.trim();
    let lower = trimmed.to_ascii_lowercase();
    if trimmed.is_empty() || lower == "jimubots" || is_cargo_test_runner_stem(&lower) || !lower.starts_with("jimubots") {
        return ShellProfile::legacy();
    }
    let tag = trimmed["jimubots".len()..].trim_matches(|c: char| matches!(c, '-' | '_' | '.' | ' '));
    if tag.is_empty() { return ShellProfile::legacy(); }
    ShellProfile {
        exe_stem: trimmed.into(), is_isolated: true, instance_tag: Some(tag.into()),
        app_display_name: format!("玄圭AI {tag}"), backend_exe_stem: format!("{trimmed}-server"),
        default_runtime_dir: format!("runtime{tag}"), default_data_dir: ISOLATED_DATA_DIR_NAME.into(),
        default_server_port: ISOLATED_SERVER_PORT, default_control_port: ISOLATED_SHELL_CONTROL_PORT,
        default_trial_port: ISOLATED_TRIAL_PORT, mutex_prefix: format!("Local\\JimuBotsShell_{trimmed}"),
    }
}

/// 从当前进程 `std::env::current_exe()` 的文件名 stem 推导壳子运行档案。
pub fn resolve_current_shell_profile() -> ShellProfile {
    let stem = std::env::current_exe().ok().and_then(|p| p.file_stem()?.to_str().map(str::to_string)).unwrap_or_default();
    resolve_shell_profile(&stem)
}

/// 计算指定运行档案与数据目录对应的 Windows 单实例互斥锁全名。
pub fn build_single_instance_mutex_name(profile: &ShellProfile, data_dir: &Path) -> String {
    format!("{}_{:08x}", profile.mutex_prefix, fnv1a_32(&data_dir.to_string_lossy().to_ascii_lowercase()))
}

/// 解析后的命令行开关。
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct CliArgs { pub data_dir: Option<PathBuf>, pub port: Option<u16>, pub tray_only: bool, pub show_version: bool, pub show_help: bool }

/// 托管外部服务在壳子中的窗口展示模式（由 `/api/programs` 的 `window_mode` 配置驱动）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowMode { Detachable, Embedded, External }

/// 根据 `window_mode` 决定的打开动作分派结果（全面改用 Tauri 原生独立窗口，不再跳转系统默认浏览器）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProgramDispatchAction { OpenDetachedWindow, FocusMainEmbedded, OpenStandaloneWindow }

/// 来自 `GET /api/programs` 的单个受托管外部服务条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProgramItem {
    pub name: String, pub title: String, pub state: String, pub window_mode: WindowMode,
    pub mode: String, pub controllable: bool, pub url: Option<String>, pub port: Option<u16>, pub note: Option<String>,
}

/// 零 C 盘便携运行路径布局（所有缓存锁死在 `<dataDir>\cache\`）。
#[derive(Debug, Clone, Serialize)]
pub struct PortablePaths {
    pub exe_dir: String, pub data_dir: String, pub updates_dir: String, pub config_path: String,
    pub webview2_dir: String, pub tmp_dir: String, pub xdg_cache_dir: String, pub xdg_data_dir: String,
    pub xdg_config_dir: String, pub log_file: String, pub zero_c_drive_verified: bool, pub zero_c_drive_warnings: Vec<String>,
}

/// 热更新 `<dataDir>/updates/pending.json` 描述清单。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingUpdateManifest {
    pub binary_name: String, pub sha256: String, pub version: String, pub build_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub created_at: Option<String>,
}

/// 后端启动目标定位结果：优先同级编译产物，开发态自动回退 Bun 源码入口。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackendTarget {
    Binary(PathBuf),
    DevBun { bun_bin: String, repo_root: PathBuf, entry_ts: PathBuf },
    Missing(String),
}

impl BackendTarget {
    /// 用于界面与状态 JSON 展示的启动方式标签。
    pub fn launch_mode(&self) -> &'static str {
        match self { Self::Binary(_) => "binary", Self::DevBun { .. } => "bun-dev", Self::Missing(_) => "missing" }
    }
    /// 返回可读的目标路径描述。
    pub fn display_path(&self) -> String {
        match self { Self::Binary(p) | Self::DevBun { entry_ts: p, .. } => clean_path_string(p), Self::Missing(r) => r.clone() }
    }
}

/// 完成入口校验与环境变量锁定后的壳子配置快照。
#[derive(Debug, Clone)]
pub struct ShellConfig {
    pub profile: ShellProfile, pub paths: PortablePaths, pub data_dir_path: PathBuf, pub runtime_dir_path: PathBuf,
    pub updates_dir_path: PathBuf, pub config_file_path: PathBuf, pub webview2_dir_path: PathBuf, pub log_file_path: PathBuf,
    pub cli_port: Option<u16>, pub port: u16, pub control_port: u16, pub trial_port: u16, pub tray_only: bool, pub backend_target: BackendTarget,
}

/// 返回给壳子前端展示的系统状态快照（零业务逻辑）。
#[derive(Debug, Clone, Serialize)]
pub struct SupervisorStatus {
    pub shell_version: String, pub state: String, pub port: u16, pub base_url: String, pub launch_mode: String,
    pub backend_path: String, pub backend_pid: Option<u32>, pub managed_by_shell: bool, pub health_ok: bool,
    pub backend_version: Option<String>, pub backend_engine: Option<String>, pub programs_available: bool,
    pub programs: Vec<ProgramItem>, pub hot_update_state: String, pub hot_update_message: Option<String>,
    pub hot_update_version: Option<String>, pub hot_update_build_id: Option<String>, pub hot_update_applied_seq: u64,
    pub last_error: Option<String>, pub paths: PortablePaths,
}

/// 去掉 Windows `\\?\` 前缀以便于显示与传递给常规 CLI。
pub fn clean_path_string(path: &Path) -> String {
    let raw = path.to_string_lossy();
    raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string()
}

/// 判断路径是否落在系统 `C:` 盘（零 C 盘守卫）。
pub fn is_c_drive_path(path_str: &str) -> bool {
    let n = path_str.replace('\\', "/").to_ascii_lowercase();
    n == "c:" || n.starts_with("c:/")
}

/// 校验并解析 CLI 参数（支持 `--data`、`--port`、`--tray`、`--version`、`--help`）。
pub fn parse_cli_args(args: &[String]) -> Result<CliArgs, String> {
    let (mut parsed, mut i) = (CliArgs::default(), 0usize);
    while i < args.len() {
        match args[i].as_str() {
            "--tray" => parsed.tray_only = true,
            "--version" | "-v" => parsed.show_version = true,
            "--help" | "-h" => parsed.show_help = true,
            "--data" => {
                parsed.data_dir = Some(validate_data_dir_arg(args.get(i + 1).ok_or("参数 --data 缺少目录取值")?)?);
                i += 1;
            }
            "--port" => {
                parsed.port = Some(parse_valid_port(args.get(i + 1).ok_or("参数 --port 缺少端口号取值")?)?);
                i += 1;
            }
            arg if arg.starts_with("--data=") => parsed.data_dir = Some(validate_data_dir_arg(&arg[7..])?),
            arg if arg.starts_with("--port=") => parsed.port = Some(parse_valid_port(&arg[7..])?),
            arg => return Err(format!("不支持的命令行参数：{arg}")),
        }
        i += 1;
    }
    Ok(parsed)
}

/// 校验 `--data` 命令行参数非空且不含目录穿越段 `..`。
fn validate_data_dir_arg(raw: &str) -> Result<PathBuf, String> {
    let t = raw.trim();
    if t.is_empty() { return Err("--data 不能为空字符串".into()); }
    if has_parent_traversal(t) { return Err(format!("--data 禁止包含目录穿越段 `..`：{t}")); }
    Ok(PathBuf::from(t))
}

/// 检测路径字符串或路径组件中是否包含父目录穿越段 `..`。
fn has_parent_traversal(raw: &str) -> bool {
    raw.split(['/', '\\']).any(|s| s == "..") || Path::new(raw).components().any(|c| matches!(c, Component::ParentDir))
}

/// 解析合法非零 TCP 端口号（`1..=65535`）。
fn parse_valid_port(raw: &str) -> Result<u16, String> {
    let p = raw.trim().parse::<u16>().map_err(|_| format!("无效端口号：{raw}"))?;
    if p == 0 { return Err("端口号必须在 1~65535 之间".into()); }
    Ok(p)
}

/// 宿主操作系统类型（可注入纯函数，便于跨平台单测覆盖全部分支）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostOs { Windows, MacOs, Linux }

/// 数据目录来源标识。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DataDirSource { Cli, Env, PortableSibling, MacBesideApp, MacAppSupport, LinuxXdg, WindowsLocalAppData, DevProbe }

/// 跨平台数据目录解析入参（纯函数接口）。
pub struct DataDirProbe<'a> {
    pub cli_data: Option<&'a Path>, pub env_data: Option<&'a str>, pub exe_dir: &'a Path, pub cwd: &'a Path,
    pub os: HostOs, pub home: Option<&'a Path>, pub xdg_data_home: Option<&'a Path>, pub local_app_data: Option<&'a Path>,
    pub appimage: bool, pub dev_candidates: &'a [PathBuf], pub is_writable_dir: &'a dyn Fn(&Path) -> bool,
}

/// 跨平台数据目录与热更新 runtime 目录解析结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedDataDir { pub data_dir: PathBuf, pub runtime_dir: PathBuf, pub source: DataDirSource }

/// 将相对数据路径基于当前工作目录转为绝对路径。
fn absolutize_data_path(path: PathBuf, cwd: &Path) -> PathBuf { if path.is_absolute() { path } else { cwd.join(path) } }
/// 判断可执行目录是否位于 macOS Gatekeeper AppTranslocation 只读随机挂载路径内。
fn is_macos_translocated(exe_dir: &Path) -> bool { exe_dir.components().any(|c| c.as_os_str() == "AppTranslocation") }
/// 返回当前编译目标对应的宿主操作系统枚举值。
fn current_host_os() -> HostOs {
    if cfg!(target_os = "windows") { HostOs::Windows } else if cfg!(target_os = "macos") { HostOs::MacOs } else { HostOs::Linux }
}

/// 真实写权限探针：目录存在时创建临时探针文件并立即删除；目录不存在时探测最近现存祖先目录。
pub fn probe_dir_writable(dir: &Path) -> bool {
    let mut cursor = Some(dir);
    while let Some(d) = cursor {
        if d.is_dir() {
            let probe = d.join(format!(".jimubots-write-probe-{}", std::process::id()));
            let ok = OpenOptions::new().write(true).create_new(true).open(&probe).is_ok();
            let _ = fs::remove_file(&probe);
            return ok;
        }
        cursor = d.parent();
    }
    false
}

/// 仅在 debug 构建中收集开发态数据目录探测候选列表（release 构建恒返回空）。
fn collect_debug_dev_data_candidates_for(exe_dir: &Path, default_data_dir_name: &str) -> Vec<PathBuf> {
    #[cfg(debug_assertions)]
    {
        let mut out: Vec<PathBuf> = std::env::var_os("JIMUBOTS_DEV_DATA_CANDIDATES")
            .map(|v| std::env::split_paths(&v).filter(|p| p.is_absolute()).collect())
            .unwrap_or_default();
        if let Some(parent) = exe_dir.parent() { out.push(parent.join(default_data_dir_name)); }
        out
    }
    #[cfg(not(debug_assertions))]
    { let _ = (exe_dir, default_data_dir_name); Vec::new() }
}

/// 构造 macOS 默认用户数据回退路径 `~/Library/Application Support/JimuBots/<default_name>`。
fn mac_app_support_dir(home: Option<&Path>, default_name: &str) -> Result<PathBuf, String> {
    home.map(|h| h.join("Library").join("Application Support").join("JimuBots").join(default_name))
        .ok_or_else(|| "无法解析 HOME，无法定位 ~/Library/Application Support".into())
}

/// 按给定默认数据目录名跨平台解析数据目录与热更新 runtime 目录。
pub fn resolve_data_dir_for_profile(probe: &DataDirProbe<'_>, default_data_dir_name: &str) -> Result<ResolvedDataDir, String> {
    // 1. 判定可执行目录是否处于只读包并构造统一结果收尾闭包
    let bundle = macos_app_bundle_dirs(probe.exe_dir);
    let exe_writable = bundle.is_none() && !probe.appimage && (probe.is_writable_dir)(probe.exe_dir);
    let done = |data: PathBuf, source: DataDirSource| Ok(ResolvedDataDir {
        runtime_dir: if exe_writable { probe.exe_dir.join("runtime") } else { data.join("runtime") },
        data_dir: data, source,
    });


    // 2. 优先匹配显式 CLI `--data`、环境变量 `JIMUBOTS_DATA_DIR` 及同级便携配置目录
    if let Some(path) = probe.cli_data {
        let text = path.to_string_lossy();
        if has_parent_traversal(&text) { return Err(format!("数据目录禁止包含 `..`：{text}")); }
        return done(absolutize_data_path(path.to_path_buf(), probe.cwd), DataDirSource::Cli);
    }
    if let Some(raw_env) = probe.env_data.map(str::trim).filter(|s| !s.is_empty()) {
        if has_parent_traversal(raw_env) { return Err(format!("JIMUBOTS_DATA_DIR 禁止包含 `..`：{raw_env}")); }
        return done(absolutize_data_path(PathBuf::from(raw_env), probe.cwd), DataDirSource::Env);
    }
    let sibling_default = probe.exe_dir.join(default_data_dir_name);
    if sibling_default.join(CONFIG_FILE_NAME).is_file() { return done(sibling_default, DataDirSource::PortableSibling); }


    // 3. 处理 macOS `.app` 应用包、debug 开发探测候选及各平台默认用户目录回退
    // macOS `.app/Contents/MacOS/` 打包态：未触发 AppTranslocation 且同级存在可写数据目录时优先便携模式，
    // 否则在 macOS 上自动回退 `~/Library/Application Support/JimuBots/<default_data_dir_name>`（绝不写入签名包内部）。
    if let Some(bundle_dirs) = bundle.as_ref() {
        let beside = bundle_dirs.bundle_parent.join(default_data_dir_name);
        if !is_macos_translocated(probe.exe_dir) && (beside.join(CONFIG_FILE_NAME).is_file() || beside.is_dir()) && (probe.is_writable_dir)(&beside) {
            return done(beside, DataDirSource::MacBesideApp);
        }
        if probe.os == HostOs::MacOs {
            return done(mac_app_support_dir(probe.home, default_data_dir_name)?, DataDirSource::MacAppSupport);
        }
    }

    // 仅开发构建（debug_assertions）允许从 JIMUBOTS_DEV_DATA_CANDIDATES / 父目录发现已有 config.yaml，
    // release 构建零硬编码且不向上探测开发目录。
    #[cfg(debug_assertions)]
    for candidate in probe.dev_candidates.iter().filter(|c| c.is_absolute()) {
        if candidate.join(CONFIG_FILE_NAME).is_file() { return done(candidate.clone(), DataDirSource::DevProbe); }
    }

    match probe.os {
        HostOs::Windows => {
            if (probe.is_writable_dir)(probe.exe_dir) { return done(sibling_default, DataDirSource::PortableSibling); }
            if let Some(local) = probe.local_app_data { return done(local.join("JimuBots").join(default_data_dir_name), DataDirSource::WindowsLocalAppData); }
            done(sibling_default, DataDirSource::PortableSibling)
        }
        HostOs::MacOs => if exe_writable { done(sibling_default, DataDirSource::PortableSibling) }
            else { done(mac_app_support_dir(probe.home, default_data_dir_name)?, DataDirSource::MacAppSupport) },
        HostOs::Linux => {
            if exe_writable { return done(sibling_default, DataDirSource::PortableSibling); }
            let xdg_base = probe.xdg_data_home.filter(|p| p.is_absolute()).map(Path::to_path_buf)
                .or_else(|| probe.home.map(|h| h.join(".local").join("share")))
                .ok_or_else(|| "无法解析 XDG_DATA_HOME 或 HOME，无法定位用户数据目录".to_string())?;
            let sub = if default_data_dir_name == DEFAULT_DATA_DIR_NAME { "jimubots".into() } else { format!("jimubots-{}", default_data_dir_name.to_ascii_lowercase()) };
            done(xdg_base.join(sub), DataDirSource::LinuxXdg)
        }
    }
}

/// 跨平台解析数据目录与热更新 runtime 目录：
/// 1. CLI `--data` 与 `JIMUBOTS_DATA_DIR` 永远最高优先；
/// 2. Windows 便携同级 `jimubotsData`（含 `config.yaml` 或 `exe_dir` 可写）100% 保持原行为；
/// 3. macOS `.app` 在同级便携目录不可写或处于 AppTranslocation 时自动回退 `~/Library/Application Support/JimuBots/jimubotsData`；
/// 4. Linux AppImage 或只读 `exe_dir` 自动回退 `$XDG_DATA_HOME/jimubots` 或 `~/.local/share/jimubots`；
/// 5. 当 `exe_dir` 不可写（macOS `.app` / Linux AppImage / 只读安装目录）时，热更新 `runtime_dir` 自动回退至 `<data_dir>/runtime`。
pub fn resolve_data_dir_for(probe: &DataDirProbe<'_>) -> Result<ResolvedDataDir, String> {
    resolve_data_dir_for_profile(probe, DEFAULT_DATA_DIR_NAME)
}

/// 读取当前宿主环境变量并委托纯函数 `resolve_data_dir_for_profile` 完成数据目录解析。
fn resolve_data_dir_from_env(
    cli_data: Option<&Path>, env_data: Option<&str>, exe_dir: &Path, cwd: &Path, default_data_dir_name: &str,
) -> Result<ResolvedDataDir, String> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from);
    let xdg = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let dev = collect_debug_dev_data_candidates_for(exe_dir, default_data_dir_name);
    resolve_data_dir_for_profile(&DataDirProbe {
        cli_data, env_data, exe_dir, cwd, os: current_host_os(), home: home.as_deref(),
        xdg_data_home: xdg.as_deref(), local_app_data: local.as_deref(),
        appimage: std::env::var_os("APPIMAGE").is_some(), dev_candidates: &dev, is_writable_dir: &probe_dir_writable,
    }, default_data_dir_name)
}

/// 按给定默认数据目录名解析数据目录绝对路径。
pub fn resolve_data_dir_with_profile(
    cli_data: Option<&Path>, env_data: Option<&str>, exe_dir: &Path, cwd: &Path, default_data_dir_name: &str,
) -> Result<PathBuf, String> {
    resolve_data_dir_from_env(cli_data, env_data, exe_dir, cwd, default_data_dir_name).map(|r| r.data_dir)
}

/// 解析数据目录绝对路径：CLI `--data` > `JIMUBOTS_DATA_DIR` > 同级便携 `jimubotsData` > 平台用户目录回退。
pub fn resolve_data_dir(cli_data: Option<&Path>, env_data: Option<&str>, exe_dir: &Path, cwd: &Path) -> Result<PathBuf, String> {
    resolve_data_dir_with_profile(cli_data, env_data, exe_dir, cwd, DEFAULT_DATA_DIR_NAME)
}

/// 剥离 YAML 行内 `#` 注释（保留引号内字符）。
fn strip_yaml_comment(line: &str) -> &str {
    let (mut in_s, mut in_d) = (false, false);
    for (idx, ch) in line.char_indices() {
        match ch {
            '\'' if !in_d => in_s = !in_s,
            '"' if !in_s => in_d = !in_d,
            '#' if !in_s && !in_d => return &line[..idx],
            _ => {}
        }
    }
    line
}

/// 剥离 YAML 标量首尾成对单引号或双引号。
fn unquote_scalar(raw: &str) -> &str {
    let t = raw.trim();
    if t.len() >= 2 && ((t.starts_with('"') && t.ends_with('"')) || (t.starts_with('\'') && t.ends_with('\''))) { &t[1..t.len() - 1] } else { t }
}

/// 将 YAML 标量解析为非零 `u16` 端口号。
fn parse_nonzero_u16(val: &str) -> Option<u16> { unquote_scalar(val).parse::<u16>().ok().filter(|&p| p > 0) }

/// 从 `config.yaml` 指定顶层段（如 `server.port` 或 `ports.shell`）读取非零端口号。
fn parse_section_port_from_config_yaml(yaml_text: &str, section_name: &str, key_name: &str) -> Option<u16> {
    let section_prefix = format!("{section_name}:");
    let (mut in_section, mut section_indent) = (false, 0usize);
    for raw_line in yaml_text.trim_start_matches('\u{feff}').lines() {
        let trimmed_end = strip_yaml_comment(raw_line).trim_end();
        let content = trimmed_end.trim();
        if content.is_empty() { continue; }
        let indent = trimmed_end.len() - trimmed_end.trim_start().len();
        if in_section && indent <= section_indent { in_section = false; }
        if !in_section && indent == 0 {
            if let Some(rest) = content.strip_prefix(&section_prefix) {
                let inline = rest.trim();
                if let Some(inner) = inline.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
                    if let Some(port) = inner.split(',').filter_map(|p| p.split_once(':')).find(|(k, _)| k.trim() == key_name).and_then(|(_, v)| parse_nonzero_u16(v)) {
                        return Some(port);
                    }
                } else if inline.is_empty() {
                    (in_section, section_indent) = (true, indent);
                }
                continue;
            }
        }
        if in_section {
            if let Some(port) = content.split_once(':').filter(|(k, _)| k.trim() == key_name).and_then(|(_, v)| parse_nonzero_u16(v)) {
                return Some(port);
            }
        }
    }
    None
}

/// 从 `config.yaml` 文本中读取 `server.port`（轻量零依赖解析，兼容注释、引号、CRLF 与单行 `{ port: ... }`）。
pub fn parse_port_from_config_yaml(yaml_text: &str) -> Option<u16> { parse_section_port_from_config_yaml(yaml_text, "server", "port") }

/// 从 `config.yaml` 文本中读取 `ports.shell`（轻量零依赖解析，兼容注释、引号、CRLF 与单行 `{ shell: ... }`）。
pub fn parse_shell_control_port_from_config_yaml(yaml_text: &str) -> Option<u16> { parse_section_port_from_config_yaml(yaml_text, "ports", "shell") }

/// 解析最终生效端口（支持指定运行档案回退默认端口）：CLI `--port` > `<dataDir>/config.yaml` `server.port` > `default_port`。
pub fn resolve_effective_port_with_default(cli_port: Option<u16>, config_yaml_path: &Path, default_port: u16) -> u16 {
    cli_port.or_else(|| fs::read_to_string(config_yaml_path).ok().and_then(|t| parse_port_from_config_yaml(&t))).unwrap_or(default_port)
}

/// 解析最终生效端口：CLI `--port` > `<dataDir>/config.yaml` `server.port` > 默认 `30186`。
pub fn resolve_effective_port(cli_port: Option<u16>, config_yaml_path: &Path) -> u16 {
    resolve_effective_port_with_default(cli_port, config_yaml_path, DEFAULT_SERVER_PORT)
}

/// 解析壳子本机回环控制 API 端口（支持指定运行档案回退默认端口）：`<dataDir>/config.yaml` `ports.shell` > `default_port`。
pub fn resolve_shell_control_port_with_default(config_yaml_path: &Path, default_port: u16) -> u16 {
    fs::read_to_string(config_yaml_path).ok().and_then(|t| parse_shell_control_port_from_config_yaml(&t)).unwrap_or(default_port)
}

/// 解析壳子本机回环控制 API 端口：`<dataDir>/config.yaml` `ports.shell` > 默认 `30185`。
pub fn resolve_shell_control_port(config_yaml_path: &Path) -> u16 {
    resolve_shell_control_port_with_default(config_yaml_path, DEFAULT_SHELL_CONTROL_PORT)
}

/// 按给定后端基础名与目标平台标志返回主服务二进制文件名。
pub fn expected_backend_binary_name_for_stem_windows(backend_stem: &str, is_windows: bool) -> String {
    if is_windows { format!("{backend_stem}.exe") } else { backend_stem.into() }
}
/// 按给定后端基础名返回当前平台的主服务二进制文件名。
pub fn expected_backend_binary_name_for_stem(backend_stem: &str) -> String { expected_backend_binary_name_for_stem_windows(backend_stem, cfg!(windows)) }
/// 按目标平台标志返回主服务二进制文件名（Windows 为 `jimubots-server.exe`，非 Windows 为 `jimubots-server`）。
pub fn expected_backend_binary_name_for_windows(is_windows: bool) -> String { expected_backend_binary_name_for_stem_windows(BACKEND_EXE_STEM, is_windows) }
/// 返回当前平台的主服务二进制文件名（`#[cfg(windows)]` 为 `jimubots-server.exe`，`#[cfg(not(windows))]` 为 `jimubots-server`）。
pub fn expected_backend_binary_name() -> String { expected_backend_binary_name_for_stem(BACKEND_EXE_STEM) }

/// macOS `.app` 应用包目录布局解析结果（`*.app/Contents/MacOS/` -> `Contents/Resources/` 与 `.app` 上级目录）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacOsBundleDirs { pub contents_dir: PathBuf, pub resources_dir: PathBuf, pub bundle_parent: PathBuf }

/// 若 `exe_dir` 位于 macOS `*.app/Contents/MacOS` 内，返回其 `Contents/Resources` 与 `.app` 所在上级目录。
pub fn macos_app_bundle_dirs(exe_dir: &Path) -> Option<MacOsBundleDirs> {
    if exe_dir.file_name()?.to_str()? != "MacOS" { return None; }
    let contents_dir = exe_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" { return None; }
    let app_dir = contents_dir.parent()?;
    if !app_dir.file_name()?.to_str()?.to_ascii_lowercase().ends_with(".app") { return None; }
    Some(MacOsBundleDirs {
        contents_dir: contents_dir.to_path_buf(),
        resources_dir: contents_dir.join("Resources"),
        bundle_parent: app_dir.parent()?.to_path_buf(),
    })
}

/// 按指定后端基础名定位启动目标（支持优先探测可写热更新 `runtime_dir`）：
/// 1. 若提供了独立热更新 `runtime_dir`（如 macOS `.app` / Linux AppImage 回退到 `<data_dir>/runtime`），优先其内二进制；
/// 2. 其次探测同级 `runtime/<backend_stem>(.exe)`；
/// 3. 其次兼容回退同级 `<backend_stem>(.exe)`（含 macOS `Contents/MacOS/<backend_stem>`）；
/// 4. macOS `.app` 应用包内依次探测 `Contents/Resources/runtime/`、`Contents/Resources/` 与 `.app` 同级 `runtime/`；
/// 5. 仅开发构建（`debug_assertions`）无编译产物时回退 `bun src/Serve.js`（兼容旧 `src/Main.ts`）。
pub fn discover_backend_target_with_profile(exe_dir: &Path, cwd: &Path, runtime_dir: Option<&Path>, backend_stem: &str) -> BackendTarget {
    let exe_name = expected_backend_binary_name_for_stem(backend_stem);
    let exe_rt = exe_dir.join("runtime");
    if let Some(custom_rt) = runtime_dir.filter(|r| *r != exe_rt) {
        let p = custom_rt.join(&exe_name);
        if p.is_file() { return BackendTarget::Binary(p); }
    }
    let runtime_bin = exe_rt.join(&exe_name);
    if runtime_bin.is_file() { return BackendTarget::Binary(runtime_bin); }
    let sibling_bin = exe_dir.join(&exe_name);
    if sibling_bin.is_file() {
        eprintln!("[jimubots-shell] WARN: legacy layout detected, server at root ({})", clean_path_string(&sibling_bin));
        return BackendTarget::Binary(sibling_bin);
    }
    if let Some(b) = macos_app_bundle_dirs(exe_dir) {
        for cand in [b.resources_dir.join("runtime").join(&exe_name), b.resources_dir.join(&exe_name), b.bundle_parent.join("runtime").join(&exe_name), b.bundle_parent.join(&exe_name)] {
            if cand.is_file() { return BackendTarget::Binary(cand); }
        }
    }
    #[cfg(debug_assertions)]
    for start in [cwd, exe_dir] {
        let mut cursor = Some(start);
        for _ in 0..7 {
            let Some(dir) = cursor else { break };
            let entry = [dir.join("src").join("Serve.js"), dir.join("src").join("Main.ts")].into_iter().find(|p| p.is_file());
            if let Some(entry_ts) = entry {
                let bun_install = std::env::var_os("BUN_INSTALL").map(PathBuf::from);
                let bun_bin = discover_bun_executable_from_paths(std::env::var_os("PATH").as_deref(), &[dir.to_path_buf(), exe_dir.to_path_buf(), cwd.to_path_buf()], bun_install.as_deref());
                return BackendTarget::DevBun { bun_bin, repo_root: dir.to_path_buf(), entry_ts };
            }
            cursor = dir.parent();
        }
    }
    #[cfg(not(debug_assertions))]
    let _ = cwd;
    BackendTarget::Missing(format!("未找到 {exe_name}（已探测 {} 与 {}）", clean_path_string(&runtime_bin), clean_path_string(&sibling_bin)))
}

/// 定位后端启动目标（默认使用 `jimubots-server` 基础名，委托 `discover_backend_target_with_profile`）。
pub fn discover_backend_target_with_runtime(exe_dir: &Path, cwd: &Path, runtime_dir: Option<&Path>) -> BackendTarget {
    discover_backend_target_with_profile(exe_dir, cwd, runtime_dir, BACKEND_EXE_STEM)
}
/// 定位后端启动目标（向后兼容旧签名，内部委托 `discover_backend_target_with_runtime`）。
pub fn discover_backend_target(exe_dir: &Path, cwd: &Path) -> BackendTarget { discover_backend_target_with_runtime(exe_dir, cwd, None) }

/// 解析真实可直接执行的 Bun 二进制路径，绕开 Windows 下无法被 `shell:false` 拉起的 `bun.cmd`。
pub fn discover_bun_executable_from_paths(path_var: Option<&OsStr>, extra_dirs: &[PathBuf], bun_install_dir: Option<&Path>) -> String {
    let bin_name = format!("bun{}", std::env::consts::EXE_SUFFIX);
    let npm_rel = Path::new("node_modules").join("bun").join("bin").join(&bin_name);
    let path_dirs: Vec<PathBuf> = path_var.map(|p| std::env::split_paths(p).collect()).unwrap_or_default();
    if let Some(p) = path_dirs.iter().map(|d| d.join(&bin_name)).find(|p| p.is_file()) { return clean_path_string(&p); }
    // Windows npm 全局安装仅暴露 bun.cmd，真实二进制位于同目录下的 node_modules/bun/bin/bun.exe。
    if let Some(p) = path_dirs.iter().chain(extra_dirs.iter()).map(|d| d.join(&npm_rel)).find(|p| p.is_file()) {
        return clean_path_string(&p);
    }
    if let Some(p) = bun_install_dir.map(|r| r.join("bin").join(&bin_name)).filter(|p| p.is_file()) {
        return clean_path_string(&p);
    }
    bin_name
}

/// 按指定默认数据目录名探测随包分发的零密钥配置模板 `config.example.yaml`。
pub fn discover_config_example_template_for(exe_dir: &Path, data_dir: &Path, runtime_dir: &Path, default_data_dir_name: &str) -> Option<PathBuf> {
    let mut cands = Vec::new();
    if let Some(b) = macos_app_bundle_dirs(exe_dir) {
        cands.extend([
            b.resources_dir.join("runtime").join(CONFIG_EXAMPLE_FILE_NAME),
            b.resources_dir.join(CONFIG_EXAMPLE_FILE_NAME),
            b.bundle_parent.join(default_data_dir_name).join(CONFIG_EXAMPLE_FILE_NAME),
            b.bundle_parent.join("runtime").join(CONFIG_EXAMPLE_FILE_NAME),
            b.bundle_parent.join(CONFIG_EXAMPLE_FILE_NAME),
        ]);
    }
    if let Some(appdir) = std::env::var_os("APPDIR").map(PathBuf::from) {
        cands.extend([
            appdir.join("usr").join("share").join("jimubots").join(CONFIG_EXAMPLE_FILE_NAME),
            appdir.join("runtime").join(CONFIG_EXAMPLE_FILE_NAME),
            appdir.join(CONFIG_EXAMPLE_FILE_NAME),
        ]);
    }
    cands.extend([
        runtime_dir.join(CONFIG_EXAMPLE_FILE_NAME),
        exe_dir.join("runtime").join(CONFIG_EXAMPLE_FILE_NAME),
        exe_dir.join(CONFIG_EXAMPLE_FILE_NAME),
        exe_dir.join(default_data_dir_name).join(CONFIG_EXAMPLE_FILE_NAME),
        data_dir.join(CONFIG_EXAMPLE_FILE_NAME),
    ]);
    cands.into_iter().find(|p| p.is_file())
}

/// 按优先级定位随包分发的零密钥配置模板 `config.example.yaml`（支持 macOS `.app`、Linux AppImage/XDG 与便携目录）。
pub fn discover_config_example_template(exe_dir: &Path, data_dir: &Path, runtime_dir: &Path) -> Option<PathBuf> {
    discover_config_example_template_for(exe_dir, data_dir, runtime_dir, DEFAULT_DATA_DIR_NAME)
}

/// 首次启动安全预置 `<data_dir>/config.yaml`（支持自定义默认数据目录名）。
pub fn seed_config_yaml_if_missing_for(exe_dir: &Path, data_dir: &Path, runtime_dir: &Path, default_data_dir_name: &str) -> Result<Option<PathBuf>, String> {
    let config_path = data_dir.join(CONFIG_FILE_NAME);
    if fs::symlink_metadata(&config_path).is_ok() { return Ok(None); }
    let Some(tpl) = discover_config_example_template_for(exe_dir, data_dir, runtime_dir, default_data_dir_name) else { return Ok(None); };
    let bytes = fs::read(&tpl).map_err(|e| format!("读取随包配置模板失败：{} ({e})", clean_path_string(&tpl)))?;
    match OpenOptions::new().write(true).create_new(true).open(&config_path) {
        Ok(mut f) => {
            f.write_all(&bytes).map_err(|e| format!("写入初始配置失败：{} ({e})", clean_path_string(&config_path)))?;
            let _ = f.flush();
        }
        Err(e) if e.kind() == ErrorKind::AlreadyExists => return Ok(None),
        Err(e) => return Err(format!("创建初始配置失败：{} ({e})", clean_path_string(&config_path))),
    }
    // 若目标数据目录尚无 config.example.yaml，同步留存一份零密钥参考模板（已存在或失败时静默忽略）。
    let target_ex = data_dir.join(CONFIG_EXAMPLE_FILE_NAME);
    if target_ex != tpl && fs::symlink_metadata(&target_ex).is_err() {
        if let Ok(mut f) = OpenOptions::new().write(true).create_new(true).open(&target_ex) { let _ = f.write_all(&bytes); }
    }
    Ok(Some(tpl))
}

/// 首次启动安全预置 `<data_dir>/config.yaml`：
/// 仅当 `<data_dir>/config.yaml` 尚未存在时，才从随包分发的 `config.example.yaml` 原子新建一份（绝不覆盖已有配置）；
/// 若未找到模板则安静返回 `Ok(None)`，兼容开发态与自定义配置目录。
pub fn seed_config_yaml_if_missing(exe_dir: &Path, data_dir: &Path, runtime_dir: &Path) -> Result<Option<PathBuf>, String> {
    seed_config_yaml_if_missing_for(exe_dir, data_dir, runtime_dir, DEFAULT_DATA_DIR_NAME)
}

/// 按指定运行档案、可执行目录与当前工作目录完成便携环境解析（可选是否写入进程级环境变量）。
pub fn resolve_shell_config_for_profile(
    cli: &CliArgs, profile: &ShellProfile, exe_dir_in: &Path, cwd: &Path, apply_process_env: bool,
) -> Result<ShellConfig, String> {
    // 1. 解析数据目录与隔离 runtime 目录，确保目录存在并首次预置零密钥 config.yaml
    let exe_dir = exe_dir_in.to_path_buf();
    let env_data = std::env::var("JIMUBOTS_DATA_DIR").ok();
    let resolved = resolve_data_dir_from_env(cli.data_dir.as_deref(), env_data.as_deref(), &exe_dir, cwd, &profile.default_data_dir)?;
    let data_dir = resolved.data_dir;
    let runtime_dir = if profile.is_isolated && resolved.runtime_dir == exe_dir.join("runtime") {
        let iso_rt = exe_dir.join(&profile.default_runtime_dir);
        if iso_rt.is_dir() || !resolved.runtime_dir.join(profile.backend_binary_name()).is_file() { iso_rt } else { resolved.runtime_dir }
    } else {
        resolved.runtime_dir
    };
    fs::create_dir_all(&data_dir).map_err(|e| format!("数据目录无法创建：{} ({e})。请使用 --data 或 JIMUBOTS_DATA_DIR 指定可写目录", clean_path_string(&data_dir)))?;
    match seed_config_yaml_if_missing_for(&exe_dir, &data_dir, &runtime_dir, &profile.default_data_dir) {
        Ok(Some(src)) => eprintln!("[jimubots-shell] 已从随包模板预置初始配置：{} -> {}", clean_path_string(&src), clean_path_string(&data_dir.join(CONFIG_FILE_NAME))),
        Ok(None) => {}
        Err(err) => eprintln!("[jimubots-shell] WARN: 首次预置 config.yaml 失败：{err}"),
    }


    // 2. 创建便携子目录结构并按操作系统锁定 WebView2 / TEMP / XDG / WebKit 渲染环境变量
    let (updates_dir, config_path, cache_dir, logs_dir) = (data_dir.join(UPDATES_DIR_NAME), data_dir.join(CONFIG_FILE_NAME), data_dir.join("cache"), data_dir.join("logs"));
    let (webview2_dir, tmp_dir, xdg_base, log_file) = (cache_dir.join("webview2"), cache_dir.join("tmp"), cache_dir.join("xdg"), logs_dir.join("shell-backend.log"));
    let (xdg_cache_dir, xdg_data_dir, xdg_config_dir) = (xdg_base.join("cache"), xdg_base.join("data"), xdg_base.join("config"));
    for d in [&updates_dir, &cache_dir, &webview2_dir, &tmp_dir, &xdg_cache_dir, &xdg_data_dir, &xdg_config_dir, &logs_dir] { let _ = fs::create_dir_all(d); }

    let (exe_s, data_s, upd_s, cfg_s, wv_s, tmp_s, xc_s, xd_s, xcfg_s, log_s) = (
        clean_path_string(&exe_dir), clean_path_string(&data_dir), clean_path_string(&updates_dir), clean_path_string(&config_path),
        clean_path_string(&webview2_dir), clean_path_string(&tmp_dir), clean_path_string(&xdg_cache_dir),
        clean_path_string(&xdg_data_dir), clean_path_string(&xdg_config_dir), clean_path_string(&log_file),
    );
    // 仅在 Windows 便携态重定向 WebView2 / TEMP / XDG 缓存到 data_dir；
    // Linux 保留系统 XDG 变量以免破坏 GTK 主题与桌面集成。
    #[cfg(windows)]
    if apply_process_env {
        for (k, v) in [("WEBVIEW2_USER_DATA_FOLDER", &wv_s), ("TEMP", &tmp_s), ("TMP", &tmp_s), ("XDG_CACHE_HOME", &xc_s), ("XDG_DATA_HOME", &xd_s), ("XDG_CONFIG_HOME", &xcfg_s)] {
            std::env::set_var(k, v);
        }
    }
    // Linux 虚拟机（VMware SVGA / VirtualBox / KVM）与部分 NVIDIA/Wayland 驱动下，
    // WebKitGTK 2.42+ 默认开启 DMABUF 硬件渲染会导致窗口纯黑屏；在初始化 GTK/WebKit 前默认禁用
    // DMABUF 渲染器（若用户显式设置了 WEBKIT_DISABLE_DMABUF_RENDERER 则尊重用户配置）。
    #[cfg(target_os = "linux")]
    if apply_process_env && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1"); }
    #[cfg(not(any(windows, target_os = "linux")))]
    let _ = apply_process_env;


    // 3. 执行零 C 盘守卫扫描、解析主服务/控制端口并探测后端目标，组装最终配置快照
    let warnings: Vec<String> = [("dataDir", &data_s), ("updatesDir", &upd_s), ("WEBVIEW2_USER_DATA_FOLDER", &wv_s), ("TEMP/TMP", &tmp_s)]
        .into_iter()
        .filter(|(_, v)| is_c_drive_path(v))
        .map(|(l, v)| format!("{l} 位于 C 盘路径（{v}），建议移至非 C 盘目录"))
        .collect();
    let port = resolve_effective_port_with_default(cli.port, &config_path, profile.default_server_port);
    let control_port = resolve_shell_control_port_with_default(&config_path, profile.default_control_port);
    let backend_target = discover_backend_target_with_profile(&exe_dir, cwd, Some(&runtime_dir), &profile.backend_exe_stem);
    let paths = PortablePaths {
        exe_dir: exe_s, data_dir: data_s, updates_dir: upd_s, config_path: cfg_s, webview2_dir: wv_s, tmp_dir: tmp_s,
        xdg_cache_dir: xc_s, xdg_data_dir: xd_s, xdg_config_dir: xcfg_s, log_file: log_s,
        zero_c_drive_verified: warnings.is_empty(), zero_c_drive_warnings: warnings,
    };
    Ok(ShellConfig {
        profile: profile.clone(), paths, data_dir_path: data_dir, runtime_dir_path: runtime_dir, updates_dir_path: updates_dir,
        config_file_path: config_path, webview2_dir_path: webview2_dir, log_file_path: log_file, cli_port: cli.port, port,
        control_port, trial_port: profile.default_trial_port, tray_only: cli.tray_only, backend_target,
    })
}

/// 按指定运行档案、可执行目录与当前工作目录完成便携环境解析、目录创建与配置装载。
pub fn bootstrap_portable_env_with_profile(cli: &CliArgs, profile: &ShellProfile, exe_dir_in: &Path, cwd: &Path) -> Result<ShellConfig, String> {
    resolve_shell_config_for_profile(cli, profile, exe_dir_in, cwd, true)
}

/// 在 Tauri/WebView2 初始化之前完成便携目录创建与环境变量锁定，确保 Windows 便携态零写 `C:\` 且 macOS/Linux 只读包安全回退。
pub fn bootstrap_portable_env(cli: &CliArgs) -> Result<ShellConfig, String> {
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf))
        .or_else(|| std::env::current_dir().ok()).unwrap_or_else(|| PathBuf::from("."));
    let cwd = std::env::current_dir().unwrap_or_else(|_| exe_dir.clone());
    bootstrap_portable_env_with_profile(cli, &resolve_current_shell_profile(), &exe_dir, &cwd)
}

/// 解析 `/api/programs` 项目的 `window_mode` 配置字符串。
pub fn resolve_window_mode(raw: Option<&str>) -> WindowMode {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("embedded") => WindowMode::Embedded,
        Some("external" | "browser") => WindowMode::External,
        _ => WindowMode::Detachable,
    }
}

/// 将 `WindowMode` 分派到具体壳子动作（可单测验证分派逻辑）。
pub fn dispatch_window_mode(mode: WindowMode) -> ProgramDispatchAction {
    match mode {
        WindowMode::Detachable => ProgramDispatchAction::OpenDetachedWindow,
        WindowMode::Embedded => ProgramDispatchAction::FocusMainEmbedded,
        WindowMode::External => ProgramDispatchAction::OpenStandaloneWindow,
    }
}

/// 为可拆出独立窗口生成唯一、合法且防碰撞的 Tauri 窗口标签（固定前缀 `prog-` + ASCII 别名 + FNV-1a 指纹）。
/// 保证同一 `name` 始终映射到同一标签（已开则聚焦前置，绝不重复乱开），且不同中文/符号名不会碰撞。
pub fn build_program_window_label(name: &str) -> String {
    let trimmed = name.trim();
    let hash = fnv1a_32(trimmed);
    let slug = sanitize_label_slug(trimmed, 24);
    if slug.is_empty() { format!("prog-{hash:08x}") } else { format!("prog-{slug}-{hash:08x}") }
}

/// 严格校验目标地址只能为本机回环 HTTP 地址（`127.0.0.1` / `localhost` / `[::1]`），拒绝外网与脚本协议。
pub fn validate_loopback_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("程序地址不能为空或包含空白/控制字符".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    let rest = lower.strip_prefix("http://").ok_or_else(|| format!("仅允许本机 http:// 回环地址，已拒绝：{trimmed}"))?;
    let authority = &rest[..rest.find(['/', '?', '#']).unwrap_or(rest.len())];
    if authority.is_empty() || authority.contains('@') { return Err(format!("非法回环地址权限段：{trimmed}")); }
    if !is_allowed_loopback_host(authority) { return Err(format!("仅允许访问 127.0.0.1 / localhost / [::1] 回环地址：{trimmed}")); }
    Ok(trimmed.into())
}

/// 按优先级顺序从 JSON 对象中读取首个非空字符串字段值。
fn json_str<'a>(obj: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| obj.get(*k)?.as_str().map(str::trim).filter(|s| !s.is_empty()))
}

/// 解析 `GET /api/programs` JSON，兼容 `{ "programs": [...] }` 与顶层数组 `[...]`。
pub fn parse_programs_json(body: &str, main_base_url: &str) -> Result<Vec<ProgramItem>, String> {
    let root: Value = serde_json::from_str(body).map_err(|e| format!("解析 /api/programs JSON 失败：{e}"))?;
    let items = root.as_array().or_else(|| root.get("programs")?.as_array()).ok_or("/api/programs 响应缺少 programs 数组")?;
    let base_clean = main_base_url.trim_end_matches('/');
    let mut parsed = Vec::with_capacity(items.len());
    for obj in items.iter().filter_map(Value::as_object) {
        let Some(name) = json_str(obj, &["name", "id"]) else { continue };
        let mode = json_str(obj, &["mode"]).unwrap_or("managed").to_string();
        let port = obj.get("port").and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok()).filter(|&p| p > 0);
        let cand_url = json_str(obj, &["url"]).map(str::to_string)
            .or_else(|| json_str(obj, &["ui"]).map(|ui| if ui.starts_with('/') { format!("{base_clean}{ui}") } else { ui.into() }))
            .or_else(|| port.map(|p| format!("http://{LOOPBACK_HOST}:{p}/")));
        parsed.push(ProgramItem {
            name: name.into(),
            title: json_str(obj, &["title"]).unwrap_or(name).into(),
            state: json_str(obj, &["status", "state"]).unwrap_or("unknown").into(),
            window_mode: resolve_window_mode(json_str(obj, &["window_mode", "windowMode"])),
            controllable: obj.get("controllable").and_then(Value::as_bool).unwrap_or_else(|| mode != "external_probe"),
            mode, url: cand_url.and_then(|c| validate_loopback_url(&c).ok()), port,
            note: json_str(obj, &["note"]).map(str::to_string),
        });
    }
    Ok(parsed)
}

/// 极简纯标准库 HTTP/1.1 回环客户端：直连 `127.0.0.1:<port>`，完全绕过系统/环境变量代理，零新 crate 依赖。
fn http_loopback_request(method: &str, port: u16, path: &str, timeout: Duration) -> Result<(u16, String), String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout).map_err(|e| format!("连接 {addr} 失败：{e}"))?;
    let _ = (stream.set_read_timeout(Some(timeout)), stream.set_write_timeout(Some(timeout)));
    let extra = if method == "POST" { "Content-Length: 0\r\n" } else { "" };
    let req = format!("{method} {path} HTTP/1.1\r\nHost: {LOOPBACK_HOST}:{port}\r\nConnection: close\r\nAccept: application/json\r\n{extra}\r\n");
    stream.write_all(req.as_bytes()).map_err(|e| format!("发送回环请求失败：{e}"))?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| format!("读取回环响应失败：{e}"))?;
    parse_http_response(&raw)
}

/// 解析原始 HTTP/1.1 响应字节流，提取状态码并按需解码 `chunked` 响应体。
fn parse_http_response(raw_bytes: &[u8]) -> Result<(u16, String), String> {
    let split = raw_bytes.windows(4).position(|w| w == b"\r\n\r\n").ok_or("无效 HTTP 响应头")?;
    let head = String::from_utf8_lossy(&raw_bytes[..split]);
    let mut lines = head.lines();
    let status_line = lines.next().ok_or("缺少 HTTP 状态行")?;
    let status = status_line.split_whitespace().nth(1).and_then(|s| s.parse::<u16>().ok()).ok_or_else(|| format!("无效 HTTP 状态行：{status_line}"))?;
    let is_chunked = lines.filter_map(|l| l.split_once(':')).any(|(k, v)| k.trim().eq_ignore_ascii_case("transfer-encoding") && v.to_ascii_lowercase().contains("chunked"));
    let body = &raw_bytes[split + 4..];
    let decoded = if is_chunked { decode_chunked_body(body)? } else { body.to_vec() };
    Ok((status, String::from_utf8_lossy(&decoded).into_owned()))
}

/// 解码 HTTP `Transfer-Encoding: chunked` 分块传输响应正文。
fn decode_chunked_body(mut input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    while let Some(crlf) = input.windows(2).position(|w| w == b"\r\n") {
        let hex = String::from_utf8_lossy(&input[..crlf]).split(';').next().unwrap_or("").trim().to_string();
        let size = usize::from_str_radix(&hex, 16).map_err(|_| format!("无效 chunked 长度：{hex}"))?;
        input = &input[crlf + 2..];
        if size == 0 { break; }
        let take = size.min(input.len());
        out.extend_from_slice(&input[..take]);
        if take < size { break; }
        input = &input[size..];
        if let Some(rest) = input.strip_prefix(b"\r\n") { input = rest; }
    }
    Ok(out)
}

/// `/api/health` 健康检查解析结果快照。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HealthSnapshot { pub status_code: u16, pub ok: bool, pub explicit_ok_true: bool, pub version: Option<String>, pub engine: Option<String> }

/// 解析 `/api/health` HTTP 响应，提取 `ok`、`version` 与 `engine` 字段。
pub fn parse_health_json(status_code: u16, body: &str) -> Result<HealthSnapshot, String> {
    if !(200..300).contains(&status_code) { return Err(format!("/api/health 返回状态码 {status_code}")); }
    let json: Value = serde_json::from_str(body).map_err(|e| format!("/api/health JSON 解析失败：{e}"))?;
    let ok_field = json.get("ok").and_then(Value::as_bool);
    let field_str = |k: &str| json.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    Ok(HealthSnapshot {
        status_code, ok: ok_field.unwrap_or(true), explicit_ok_true: status_code == 200 && ok_field == Some(true),
        version: field_str("version"), engine: field_str("engine"),
    })
}

/// 向回环主服务发送 `/api/health` 探测请求并解析健康快照。
fn probe_health(port: u16) -> Result<HealthSnapshot, String> {
    let (status, body) = http_loopback_request("GET", port, HEALTH_PATH, Duration::from_millis(1200))?;
    parse_health_json(status, &body)
}

/// 执行严格健康检查（必须返回 HTTP 200 且显式包含 `"ok": true`，用于热更新试跑与换版验收）。
fn probe_strict_health(port: u16) -> Result<HealthSnapshot, String> {
    let snap = probe_health(port)?;
    if snap.status_code != 200 || !snap.explicit_ok_true {
        return Err(format!("/api/health 未满足 HTTP 200 且 ok=true（status={}）", snap.status_code));
    }
    Ok(snap)
}

/// 计算指定文件的流式 SHA-256 十六进制摘要（小写 64 位）。
pub fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|e| format!("打开待校验文件失败：{} ({e})", clean_path_string(path)))?;
    let (mut hasher, mut buf) = (Sha256::new(), [0u8; 65536]);
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取待校验文件失败：{} ({e})", clean_path_string(path)))?;
        if n == 0 { break; }
        hasher.update(&buf[..n]);
    }
    let mut hex = String::with_capacity(64);
    for b in hasher.finalize() { let _ = write!(&mut hex, "{b:02x}"); }
    Ok(hex)
}

/// 读取路径元数据并硬拒绝符号链接/Junction，防止热更新写入被重定向至外部路径。
fn ensure_not_symlink(path: &Path, label: &str) -> Result<fs::Metadata, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("{label} 不存在或无法读取元数据：{} ({e})", clean_path_string(path)))?;
    if meta.file_type().is_symlink() {
        return Err(format!("安全拦截：{label} 禁止为符号链接（symlink）：{}", clean_path_string(path)));
    }
    Ok(meta)
}

/// 校验热更新清单字段合法性（文件名严格匹配当前档案二进制、版本/构建号非空、SHA-256 为 64 位十六进制）。
fn validate_manifest_fields_for_stem(manifest: &PendingUpdateManifest, backend_stem: &str) -> Result<String, String> {
    let expected_bin = expected_backend_binary_name_for_stem(backend_stem);
    let clean_bin = manifest.binary_name.trim();
    if clean_bin.is_empty() || clean_bin.contains(['/', '\\', '\0']) || clean_bin == ".." || clean_bin != expected_bin {
        return Err(format!("热更新清单 binaryName 非法或与当前平台不匹配：{}（期望 {expected_bin}）", manifest.binary_name));
    }
    if manifest.version.trim().is_empty() { return Err("热更新清单缺少有效 version 字段".into()); }
    if manifest.build_id.trim().is_empty() { return Err("热更新清单缺少有效 buildId 字段".into()); }
    let expected_sha = manifest.sha256.trim().to_ascii_lowercase();
    if expected_sha.len() != 64 || !expected_sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("热更新清单 sha256 格式无效：{}", manifest.sha256));
    }
    Ok(expected_sha)
}

/// 校验单个二进制文件非符号链接、非空、大小一致且 SHA-256 摘要匹配预期值。
fn verify_binary_file(path: &Path, label: &str, expected_size: Option<u64>, expected_sha: &str, sha_ctx: &str) -> Result<String, String> {
    let meta = ensure_not_symlink(path, label)?;
    if !meta.file_type().is_file() || meta.len() == 0 {
        return Err(format!("{label}不是有效非空文件：{}", clean_path_string(path)));
    }
    if let Some(sz) = expected_size.filter(|&s| s != meta.len()) {
        return Err(format!("{label}文件大小不匹配：期望 {sz} bytes，实际 {} bytes", meta.len()));
    }
    let actual_sha = compute_file_sha256(path)?;
    if actual_sha != expected_sha {
        return Err(format!("{label}{sha_ctx}：期望 {expected_sha}，实际 {actual_sha}"));
    }
    Ok(actual_sha)
}

/// 将 `updates/` 候选二进制安全复制到壳子私有 `.staging` 文件并落盘同步（Unix 下自动赋 `0755` 权限）。
fn copy_candidate_to_private_staging(candidate_path: &Path, staging_path: &Path) -> Result<(), String> {
    let cand_meta = ensure_not_symlink(candidate_path, "待换版二进制")?;
    if !cand_meta.file_type().is_file() || cand_meta.len() == 0 {
        return Err(format!("待换版二进制不是有效非空文件：{}", clean_path_string(candidate_path)));
    }
    if let Some(parent) = staging_path.parent() {
        if !ensure_not_symlink(parent, "runtime 目录")?.file_type().is_dir() {
            return Err(format!("runtime 目标路径不是有效目录：{}", clean_path_string(parent)));
        }
    }
    remove_file_with_retry(staging_path)?;
    let mut src = fs::File::open(candidate_path).map_err(|e| format!("打开待换版二进制失败：{} ({e})", clean_path_string(candidate_path)))?;
    let mut dst = OpenOptions::new().write(true).create_new(true).open(staging_path)
        .map_err(|e| format!("创建私有暂存文件失败：{} ({e})", clean_path_string(staging_path)))?;
    let copy_res = std::io::copy(&mut src, &mut dst)
        .map_err(|e| format!("复制待换版二进制到暂存区失败：{} -> {} ({e})", clean_path_string(candidate_path), clean_path_string(staging_path)))
        .and_then(|_| dst.sync_all().map_err(|e| format!("同步暂存文件到磁盘失败：{} ({e})", clean_path_string(staging_path))));
    drop(dst);
    if let Err(err) = copy_res { let _ = remove_file_with_retry(staging_path); return Err(err); }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = fs::set_permissions(staging_path, fs::Permissions::from_mode(0o755)) {
            let _ = remove_file_with_retry(staging_path);
            return Err(format!("设置暂存二进制可执行权限失败：{} ({e})", clean_path_string(staging_path)));
        }
    }
    Ok(())
}

/// 在试跑后与最终换版前复核 `.staging` 暂存文件完整性，闭合 TOCTOU 窗口。
fn verify_staged_binary_integrity(staging_path: &Path, manifest: &PendingUpdateManifest, expected_sha: &str) -> Result<(), String> {
    verify_binary_file(staging_path, "暂存换版二进制", manifest.size_bytes, expected_sha, "二次 SHA-256 复核失败（疑似试跑期间被篡改）").map(|_| ())
}

/// 按指定后端基础名校验热更新清单与目标二进制文件完整性（禁止符号链接与路径穿越、校验 SHA-256 与文件大小）。
pub fn validate_pending_manifest_for_stem(manifest: &PendingUpdateManifest, candidate_path: &Path, backend_stem: &str) -> Result<String, String> {
    let expected_sha = validate_manifest_fields_for_stem(manifest, backend_stem)?;
    verify_binary_file(candidate_path, "待换版二进制", manifest.size_bytes, &expected_sha, " SHA-256 校验失败（可能已被篡改或写入未完成）")
}

/// 校验热更新清单与目标二进制文件完整性（禁止符号链接与路径穿越、校验 SHA-256 与文件大小）。
pub fn validate_pending_manifest(manifest: &PendingUpdateManifest, candidate_path: &Path) -> Result<String, String> {
    validate_pending_manifest_for_stem(manifest, candidate_path, BACKEND_EXE_STEM)
}

/// 在既有文件路径末尾追加后缀（如 `.prev`、`.staging`），保留原扩展名。
fn append_file_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = OsString::from(path.as_os_str());
    os.push(suffix);
    PathBuf::from(os)
}

/// 判断文件系统错误是否属于 Windows 瞬时句柄占用（适合短暂退避重试）。
fn is_retryable_fs_error(err: &std::io::Error) -> bool {
    err.kind() == ErrorKind::PermissionDenied || { #[cfg(windows)] { matches!(err.raw_os_error(), Some(5 | 32 | 33)) } #[cfg(not(windows))] { false } }
}

/// 带短暂重试机制删除文件（适配 Windows 下刚退出的可执行文件句柄延迟释放）。
fn remove_file_with_retry(path: &Path) -> Result<(), String> {
    if fs::symlink_metadata(path).is_err() { return Ok(()); }
    for attempt in 0..12 {
        match fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) if is_retryable_fs_error(&e) && attempt < 11 => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return Err(format!("删除文件失败：{} ({e})", clean_path_string(path))),
        }
    }
    Ok(())
}

/// 带短暂重试机制执行原子文件重命名（目标已存在时先清理再替换）。
fn rename_file_with_retry(from: &Path, to: &Path) -> Result<(), String> {
    for attempt in 0..12 {
        if fs::symlink_metadata(to).is_ok() { let _ = remove_file_with_retry(to); }
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if is_retryable_fs_error(&e) && attempt < 11 => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return Err(format!("原子重命名失败：{} -> {} ({e})", clean_path_string(from), clean_path_string(to))),
        }
    }
    Err(format!("原子重命名重试耗尽：{} -> {}", clean_path_string(from), clean_path_string(to)))
}

/// 检测本机回环指定端口当前是否有服务正在监听。
fn is_port_listening(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(150)).is_ok()
}

/// 校验本机回环指定端口处于完全空闲可绑定状态（用于热更新试跑前置检查）。
fn ensure_port_free(port: u16) -> Result<(), String> {
    if is_port_listening(port) || TcpListener::bind((LOOPBACK_HOST, port)).is_err() {
        return Err(format!("端口 {LOOPBACK_HOST}:{port} 已被占用"));
    }
    Ok(())
}

/// 在超时窗口内轮询等待旧版主服务端口释放。
fn wait_port_released(port: u16, timeout: Duration, had_owned_child: bool) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        if !is_port_listening(port) && (TcpListener::bind((LOOPBACK_HOST, port)).is_ok() || had_owned_child) { return Ok(()); }
        if Instant::now() >= deadline { return Err(format!("旧版主服务端口 {LOOPBACK_HOST}:{port} 在 {} 秒内未释放", timeout.as_secs())); }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// 读取日志文件末尾至多 `max_chars` 个字符，用于拼装热更新试跑失败诊断信息。
fn read_log_tail(log_path: &Path, max_chars: usize) -> String {
    let Ok(text) = fs::read_to_string(log_path) else { return String::new() };
    let t = text.trim();
    let count = t.chars().count();
    if count <= max_chars { t.into() } else { t.chars().skip(count - max_chars).collect() }
}

/// 终止托管 `JobChild` 并在 4 秒内等待内核彻底清空整个进程树。
fn terminate_and_drain_child(mut child: JobChild) {
    let _ = child.terminate();
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline && !child.is_drained().unwrap_or(true) { std::thread::sleep(Duration::from_millis(50)); }
}

/// RAII 守卫：确保热更新执行完毕或提前返回时自动复位 `updating` 原子标志。
struct UpdatingFlagGuard<'a>(&'a AtomicBool);
impl Drop for UpdatingFlagGuard<'_> { fn drop(&mut self) { self.0.store(false, Ordering::SeqCst); } }

/// 拉取并解析主服务 `GET /api/programs` 托管外部服务列表（404 表示未启用扩展托管）。
fn fetch_programs(port: u16, base_url: &str) -> Result<(bool, Vec<ProgramItem>), String> {
    let (status, body) = http_loopback_request("GET", port, PROGRAMS_PATH, Duration::from_millis(1500))?;
    if status == 404 { return Ok((false, Vec::new())); }
    if !(200..300).contains(&status) { return Err(format!("/api/programs 返回状态码 {status}")); }
    Ok((true, parse_programs_json(&body, base_url)?))
}

/// 对 URL 路径单段进行 RFC 3986 百分号编码。
fn url_encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') { out.push(b as char); }
        else { let _ = write!(&mut out, "%{b:02X}"); }
    }
    out
}

#[cfg(test)] type TestCommandHook = Arc<dyn Fn(&Path, u16, bool) -> Command + Send + Sync>;
#[cfg(test)] type TestTerminateHook = Arc<dyn Fn(u16) + Send + Sync>;

/// 根据状态快照生成托盘只读热更新状态文案（零业务逻辑）。
pub fn format_hot_update_tray_label(st: &SupervisorStatus) -> String {
    match st.hot_update_state.as_str() {
        "checking" => "热更新状态：检查更新包中…".into(),
        "trial" => st.hot_update_version.as_deref().map_or_else(|| "热更新状态：安全试跑验证中…".into(), |v| format!("热更新状态：安全试跑 V{v}…")),
        "swapping" => "热更新状态：原子换版重启中…".into(),
        "applied" => match (st.hot_update_version.as_deref(), st.hot_update_build_id.as_deref()) {
            (Some(v), Some(b)) => format!("热更新状态：已切至 V{v} ({b})"),
            (Some(v), None) => format!("热更新状态：已切至 V{v}"),
            _ => "热更新状态：换版成功".into(),
        },
        "failed" => "热更新状态：换版失败（已回滚，详见 last-error.txt）".into(),
        _ => "热更新状态：待命（监听 updates/）".into(),
    }
}

/// 构造开发态 Bun 后端启动命令：`src/Serve.js` 传 `--data <dir> --port <port>`，旧版 `src/Main.ts` 传 `serve --data <dir> --port <port>`。
pub fn build_dev_bun_command(bun_bin: &str, repo_root: &Path, entry_path: &Path, data_dir: &str, port: u16, is_serve_js: bool) -> Command {
    let mut cmd = Command::new(bun_bin);
    let (entry_s, port_s) = (clean_path_string(entry_path), port.to_string());
    if is_serve_js { cmd.args([&entry_s, "--data", data_dir, "--port", &port_s]); }
    else { cmd.args([&entry_s, "serve", "--data", data_dir, "--port", &port_s]); }
    cmd.current_dir(repo_root);
    cmd
}

/// 构造编译态后端二进制启动命令：`*-server(.exe) serve --data <dir> --port <port>`。
pub fn build_binary_backend_command(bin_path: &Path, exe_dir: &str, data_dir: &str, port: u16) -> Command {
    let mut cmd = Command::new(bin_path);
    cmd.args(["serve", "--data", data_dir, "--port", &port.to_string()]).current_dir(exe_dir);
    cmd
}

/// 热更新执行失败时携带版本号与构建号的内部错误载体。
struct HotUpdateFail { msg: String, ver: Option<String>, bid: Option<String> }

/// 主服务进程监督器：拉起并守护 `jimubots-server.exe` / `jimubotsS8-server.exe` / 开发态 `bun src/Serve.js`，
/// 并执行基于 `<dataDir>/updates/` 的安全试跑、原子换版、自动回滚与托盘/界面状态同步。
pub struct BackendSupervisor {
    config: ShellConfig,
    backend_target: Mutex<BackendTarget>,
    child: Mutex<Option<JobChild>>,
    status: Mutex<SupervisorStatus>,
    stopping: AtomicBool,
    updating: AtomicBool,
    hot_update_lock: Mutex<()>,
    on_programs_changed: Box<dyn Fn(Vec<ProgramItem>) + Send + Sync>,
    on_status_changed: Box<dyn Fn(SupervisorStatus) + Send + Sync>,
    #[cfg(test)] test_command_hook: Option<TestCommandHook>,
    #[cfg(test)] test_terminate_hook: Option<TestTerminateHook>,
}

impl BackendSupervisor {
    /// 创建并启动后台监督线程（立即返回，不阻塞桌面主窗口弹出）。
    pub fn start(
        config: ShellConfig,
        on_programs_changed: Box<dyn Fn(Vec<ProgramItem>) + Send + Sync>,
        on_status_changed: Box<dyn Fn(SupervisorStatus) + Send + Sync>,
    ) -> Arc<Self> {
        let sup = Self::new_without_thread(config, on_programs_changed, on_status_changed);
        let bg = Arc::clone(&sup);
        std::thread::Builder::new().name("jimubots-supervisor".into()).spawn(move || bg.watch_loop()).expect("spawn jimubots supervisor thread");
        sup
    }

    /// 构造监督器实例但不启动后台守护线程（供 `start` 与单元测试复用）。
    fn new_without_thread(
        config: ShellConfig,
        on_programs_changed: Box<dyn Fn(Vec<ProgramItem>) + Send + Sync>,
        on_status_changed: Box<dyn Fn(SupervisorStatus) + Send + Sync>,
    ) -> Arc<Self> {
        let initial_target = config.backend_target.clone();
        let initial_status = SupervisorStatus {
            shell_version: SHELL_VERSION.into(), state: "starting".into(), port: config.port,
            base_url: format!("http://{LOOPBACK_HOST}:{}", config.port),
            launch_mode: initial_target.launch_mode().into(), backend_path: initial_target.display_path(),
            backend_pid: None, managed_by_shell: false, health_ok: false, backend_version: None, backend_engine: None,
            programs_available: false, programs: Vec::new(), hot_update_state: "idle".into(),
            hot_update_message: None, hot_update_version: None, hot_update_build_id: None,
            hot_update_applied_seq: 0, last_error: None, paths: config.paths.clone(),
        };
        Arc::new(Self {
            config, backend_target: Mutex::new(initial_target), child: Mutex::new(None), status: Mutex::new(initial_status),
            stopping: AtomicBool::new(false), updating: AtomicBool::new(false), hot_update_lock: Mutex::new(()),
            on_programs_changed, on_status_changed,
            #[cfg(test)] test_command_hook: None, #[cfg(test)] test_terminate_hook: None,
        })
    }

    /// 返回当前线程安全的状态快照。
    pub fn snapshot(&self) -> SupervisorStatus { self.status.lock().expect("supervisor status mutex poisoned").clone() }
    /// 生成供系统托盘只读菜单项展示的简短热更新状态文本（零业务逻辑）。
    pub fn hot_update_tray_label(&self) -> String { format_hot_update_tray_label(&self.snapshot()) }
    /// 立即探测一次健康与 `/api/programs` 并返回最新快照。
    pub fn refresh_now(&self) -> SupervisorStatus { let p = self.effective_port(); self.poll_once(p); self.snapshot() }

    /// 检查 `<dataDir>/updates/pending.json`，若存在则先复制至私有暂存区、校验 SHA-256、
    /// 对已校验暂存文件执行 30189 端口试跑、换版前二次复核 SHA-256、原子换版及失败回滚（全程拒绝符号链接）。
    /// 返回 `Ok(true)` 表示本次成功完成热更新换版，`Ok(false)` 表示当前无待处理更新。
    pub fn check_hot_update_now(&self) -> Result<bool, String> {
        if self.stopping.load(Ordering::SeqCst) { return Err("壳子正在退出中".into()); }
        let updates_dir = &self.config.updates_dir_path;
        match fs::symlink_metadata(updates_dir) {
            Ok(m) if m.file_type().is_symlink() => {
                let msg = format!("安全拦截：热更新目录 updates/ 禁止为符号链接（symlink）：{}", clean_path_string(updates_dir));
                self.set_hot_update_status("failed", Some(msg.clone()), None, None, Some(msg.clone()));
                return Err(msg);
            }
            Ok(m) if m.file_type().is_dir() => {}
            _ => return Ok(false),
        }
        let pending_path = updates_dir.join(PENDING_MANIFEST_FILE);
        if fs::symlink_metadata(&pending_path).is_err() { return Ok(false); }
        let _lock = self.hot_update_lock.lock().map_err(|_| "热更新锁异常".to_string())?;
        if self.stopping.load(Ordering::SeqCst) { return Err("壳子正在退出中".into()); }
        if !ensure_not_symlink(updates_dir, "热更新目录 updates/")?.file_type().is_dir() { return Ok(false); }
        let Ok(meta) = fs::symlink_metadata(&pending_path) else { return Ok(false) };
        let (failed_path, last_error_path) = (updates_dir.join(FAILED_MANIFEST_FILE), updates_dir.join(LAST_ERROR_FILE));
        if meta.file_type().is_symlink() {
            let msg = format!("安全拦截：pending.json 禁止为符号链接（symlink）：{}", clean_path_string(&pending_path));
            self.record_hot_update_failure(&pending_path, &failed_path, &last_error_path, &msg, None, None);
            return Err(msg);
        }
        if !meta.file_type().is_file() { return Ok(false); }

        self.updating.store(true, Ordering::SeqCst);
        let _flag = UpdatingFlagGuard(&self.updating);
        match self.execute_pending_hot_update(&pending_path, &last_error_path) {
            Ok(v) => Ok(v),
            Err(f) => {
                self.record_hot_update_failure(&pending_path, &failed_path, &last_error_path, &f.msg, f.ver, f.bid);
                Err(f.msg)
            }
        }
    }

    /// 重启主后端服务：经 Job Object 干净终止整棵子进程树后重新拉起并等待 `/api/health` 就绪。
    pub fn restart_backend(&self) -> Result<SupervisorStatus, String> {
        if self.stopping.load(Ordering::SeqCst) { return Err("壳子正在退出中".into()); }
        if self.updating.load(Ordering::SeqCst) { return Err("正在执行热更新换版，请稍候".into()); }
        let port = resolve_effective_port_with_default(self.config.cli_port, &self.config.config_file_path, self.config.profile.default_server_port);
        let had_owned = self.terminate_owned_child_and_wait(port);
        let _ = wait_port_released(port, Duration::from_secs(4), had_owned);
        if let Err(err) = self.spawn_backend(port) { self.set_error_state(port, err.clone()); return Err(err); }
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline && !self.stopping.load(Ordering::SeqCst) {
            if probe_health(port).is_ok_and(|h| h.ok) { break; }
            std::thread::sleep(Duration::from_millis(200));
        }
        self.poll_once(port);
        Ok(self.snapshot())
    }

    /// 向主服务转发重启指定托管外部程序的请求（`POST /api/programs/<name>/restart`）。
    pub fn restart_program(&self, name: &str) -> Result<String, String> {
        let clean = name.trim();
        if clean.is_empty() { return Err("程序名称不能为空".into()); }
        let port = self.effective_port();
        let (status, body) = http_loopback_request("POST", port, &format!("/api/programs/{}/restart", url_encode_segment(clean)), Duration::from_secs(4))?;
        self.poll_once(port);
        if !(200..300).contains(&status) { return Err(format!("重启 {clean} 失败（HTTP {status}）：{body}")); }
        Ok(body)
    }

    /// 彻底停机：先尽力触发托管子进程优雅刷盘退出，再经 Job Object 一次性清零全部子进程树。
    pub fn shutdown(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        let port = self.effective_port();
        self.request_graceful_backend_exit(port);
        self.terminate_owned_child_and_wait(port);
        if let Ok(mut g) = self.status.lock() { (g.state, g.backend_pid, g.health_ok) = ("stopped".into(), None, false); }
    }

    /// 尽力向当前受管后端发送 `/api/admin/shutdown` 并短暂等待其优雅刷盘退出。
    fn request_graceful_backend_exit(&self, port: u16) {
        let alive = self.child.lock().ok().and_then(|mut g| g.as_mut().map(|c| matches!(c.try_wait(), Ok(None)))).unwrap_or(false);
        if !alive { return; }
        let _ = http_loopback_request("POST", port, "/api/admin/shutdown", Duration::from_millis(400));
        let deadline = Instant::now() + Duration::from_millis(1200);
        while Instant::now() < deadline && !self.has_owned_child_exited() { std::thread::sleep(Duration::from_millis(60)); }
    }

    /// 读取当前有效监听端口（失败时回退初始配置端口）。
    fn effective_port(&self) -> u16 { self.status.lock().map(|s| s.port).unwrap_or(self.config.port) }
    /// 读取当前后端启动目标快照。
    fn current_backend_target(&self) -> BackendTarget { self.backend_target.lock().map(|t| t.clone()).unwrap_or_else(|_| self.config.backend_target.clone()) }
    /// 更新当前后端启动目标并同步刷新状态快照中的启动模式与路径字段。
    fn set_backend_target(&self, next: BackendTarget) {
        if let Ok(mut g) = self.backend_target.lock() { *g = next.clone(); }
        if let Ok(mut st) = self.status.lock() { st.launch_mode = next.launch_mode().into(); st.backend_path = next.display_path(); }
    }
    /// 若当前处于标准便携 `exe_dir/runtime` 布局，返回兼容检测的老根目录后端二进制路径。
    fn legacy_root_binary_path(&self) -> Option<PathBuf> {
        let exe_dir = PathBuf::from(&self.config.paths.exe_dir);
        (self.config.runtime_dir_path == exe_dir.join("runtime")).then(|| exe_dir.join(self.config.profile.backend_binary_name()))
    }
    /// 返回热更新落位的目标后端二进制绝对路径（`<runtime_dir>/<backend_binary_name>`）。
    fn target_binary_path(&self) -> PathBuf { self.config.runtime_dir_path.join(self.config.profile.backend_binary_name()) }

    /// 更新热更新状态机字段、累加换版序号并向前端/托盘推送最新快照。
    fn set_hot_update_status(&self, state: &str, message: Option<String>, version: Option<String>, build_id: Option<String>, last_error: Option<String>) {
        let updated = {
            let Ok(mut st) = self.status.lock() else { return };
            st.hot_update_state = state.into();
            st.hot_update_message = message;
            if state == "applied" { st.hot_update_applied_seq = st.hot_update_applied_seq.saturating_add(1); }
            if version.is_some() { st.hot_update_version = version; }
            if build_id.is_some() { st.hot_update_build_id = build_id; }
            if last_error.is_some() { st.last_error = last_error; }
            st.clone()
        };
        (self.on_status_changed)(updated);
    }

    /// 落盘热更新失败原因至 `last-error.txt` 并将 `pending.json` 隔离为 `failed.json` 以防死循环重试。
    fn record_hot_update_failure(&self, pending: &Path, failed: &Path, last_err: &Path, reason: &str, version: Option<String>, build_id: Option<String>) {
        if !fs::symlink_metadata(&self.config.updates_dir_path).is_ok_and(|m| m.file_type().is_symlink()) {
            let _ = fs::create_dir_all(&self.config.updates_dir_path);
            let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
            let report = format!("time_unix={secs}\nversion={}\nbuild_id={}\nerror={reason}\n", version.as_deref().unwrap_or("unknown"), build_id.as_deref().unwrap_or("unknown"));
            if fs::symlink_metadata(last_err).is_ok_and(|m| m.file_type().is_symlink()) { let _ = remove_file_with_retry(last_err); }
            let _ = fs::write(last_err, report);
            if let Ok(m) = fs::symlink_metadata(pending) {
                if m.file_type().is_symlink() { let _ = remove_file_with_retry(pending); }
                else if m.file_type().is_file() { let _ = rename_file_with_retry(pending, failed); }
            }
        }
        self.set_hot_update_status("failed", Some(reason.into()), version, build_id, Some(reason.into()));
    }

    /// 执行完整热更新换版流水线：清单校验 -> 复制至私有 `.staging` -> 试跑验收 -> 二次 SHA-256 复核 -> 原子换版与失败自动回滚。
    fn execute_pending_hot_update(&self, pending_path: &Path, last_error_path: &Path) -> Result<bool, HotUpdateFail> {
        // 1. 解析并校验 pending.json 清单与候选文件路径（全链路拒绝符号链接）
        let fail0 = |msg: String| HotUpdateFail { msg, ver: None, bid: None };
        self.set_hot_update_status("checking", Some("检测到热更新清单，正在复制至私有暂存区并校验 SHA-256…".into()), None, None, None);
        ensure_not_symlink(&self.config.updates_dir_path, "热更新目录 updates/").map_err(fail0)?;
        if !ensure_not_symlink(pending_path, "pending.json").map_err(fail0)?.file_type().is_file() {
            return Err(fail0(format!("pending.json 不是有效常规文件：{}", clean_path_string(pending_path))));
        }
        let raw_json = fs::read_to_string(pending_path).map_err(|e| fail0(format!("读取 pending.json 失败：{e}")))?;
        let manifest: PendingUpdateManifest = serde_json::from_str(&raw_json).map_err(|e| fail0(format!("解析 pending.json 失败：{e}")))?;
        let (ver, bid) = (Some(manifest.version.clone()), Some(manifest.build_id.clone()));
        let fail = |msg: String| HotUpdateFail { msg, ver: ver.clone(), bid: bid.clone() };

        validate_manifest_fields_for_stem(&manifest, &self.config.profile.backend_exe_stem).map_err(&fail)?;
        let candidate_path = self.config.updates_dir_path.join(manifest.binary_name.trim());
        ensure_not_symlink(&candidate_path, "待换版二进制").map_err(&fail)?;

        let (target_path, legacy_root_path) = (self.target_binary_path(), self.legacy_root_binary_path());
        let (prev_path, staging_path) = (append_file_suffix(&target_path, ".prev"), append_file_suffix(&target_path, ".staging"));
        if let Some(p) = target_path.parent() {
            fs::create_dir_all(p).map_err(|e| fail(format!("创建目标目录失败：{} ({e})", clean_path_string(p))))?;
        }
        let fail_staged = |msg: String| { let _ = remove_file_with_retry(&staging_path); fail(msg) };


        // 2. 复制候选包至私有 .staging、校验 SHA-256 并通过独立试跑端口验证启动健康
        // 消除 ~10s TOCTOU 窗口：先将候选二进制复制到壳子私有 .staging，再基于 .staging 校验 SHA-256。
        copy_candidate_to_private_staging(&candidate_path, &staging_path).map_err(&fail_staged)?;
        let verified_sha = validate_pending_manifest_for_stem(&manifest, &staging_path, &self.config.profile.backend_exe_stem).map_err(&fail_staged)?;

        let effective_port = resolve_effective_port_with_default(self.config.cli_port, &self.config.config_file_path, self.config.profile.default_server_port);
        let trial_port = self.config.trial_port;
        if trial_port == effective_port { return Err(fail_staged(format!("试跑端口 {trial_port} 与主服务端口冲突，拒绝执行热更新"))); }
        ensure_port_free(trial_port).map_err(|e| fail_staged(format!("试跑端口不可用：{e}")))?;

        self.set_hot_update_status(
            "trial", Some(format!("正在 {LOOPBACK_HOST}:{trial_port} 对已校验暂存文件安全试跑 V{} ({})…", manifest.version, manifest.build_id)),
            ver.clone(), bid.clone(), None,
        );
        let trial_log = self.config.data_dir_path.join("logs").join("shell-trial.log");
        // 严格针对已校验的私有 .staging 文件执行试跑，绝不再次触碰 updates/ 候选文件。
        self.run_trial_verification(&staging_path, trial_port, &trial_log).map_err(&fail_staged)?;
        // 试跑通过后先对 .staging 执行一次 SHA-256 复核（若试跑期间被篡改则无需停服即中止）。
        verify_staged_binary_integrity(&staging_path, &manifest, &verified_sha).map_err(&fail_staged)?;


        // 3. 停服释放主端口、换版前再次复核 SHA-256、备份旧版为 .prev 并原子替换目标二进制
        self.set_hot_update_status("swapping", Some(format!("试跑通过，正在原子替换并重启主服务至 V{}…", manifest.version)), ver.clone(), bid.clone(), None);
        // 先停止旧版托管主服务并等待其进程树与端口释放，再做原子备份与替换。
        let had_owned = self.terminate_owned_child_and_wait(effective_port);
        let wait_dur = if had_owned { Duration::from_secs(5) } else { Duration::from_millis(300) };
        if let Err(err) = wait_port_released(effective_port, wait_dur, had_owned) {
            if had_owned { let _ = self.spawn_backend(effective_port); }
            return Err(fail_staged(format!("停止旧版主服务失败，已中止换版：{err}")));
        }
        // 紧邻最终换版 rename 前再次复核 .staging SHA-256，彻底闭合停服窗口。
        if let Err(err) = verify_staged_binary_integrity(&staging_path, &manifest, &verified_sha) {
            if had_owned { let _ = self.spawn_backend(effective_port); }
            return Err(fail_staged(err));
        }

        let prev_target = self.current_backend_target();
        let (mut had_prev, mut migrated_legacy) = (target_path.is_file(), false);
        if had_prev {
            if let Err(err) = rename_file_with_retry(&target_path, &prev_path) {
                let _ = self.spawn_backend(effective_port);
                return Err(fail_staged(format!("备份旧版主服务为 .prev 失败（可能仍被占用），已恢复：{err}")));
            }
        } else if let Some(ref legacy_path) = legacy_root_path.as_ref().filter(|p| p.is_file()) {
            // 老平铺布局首次热更新迁移到 runtime/：先将根目录旧 exe 备份到 runtime/*.prev 以保障可回滚。
            if let Err(err) = rename_file_with_retry(legacy_path, &prev_path) {
                let _ = self.spawn_backend(effective_port);
                return Err(fail_staged(format!("迁移根目录旧版主服务为 runtime/.prev 失败：{err}")));
            }
            (had_prev, migrated_legacy) = (true, true);
        }
        let restore_dest = if migrated_legacy { legacy_root_path.as_deref().unwrap_or(&target_path) } else { target_path.as_path() };
        if let Err(err) = rename_file_with_retry(&staging_path, &target_path) {
            if had_prev { let _ = rename_file_with_retry(&prev_path, restore_dest); }
            self.set_backend_target(prev_target);
            let _ = self.spawn_backend(effective_port);
            return Err(fail_staged(format!("原子替换主服务文件失败，已回滚旧版：{err}")));
        }


        // 4. 拉起新版主服务并严格验收就绪态；失败时自动从 .prev 回滚并重启旧版
        self.set_backend_target(BackendTarget::Binary(target_path.clone()));
        let launch_res = self.spawn_backend(effective_port).and_then(|()| self.wait_backend_ready_strict(effective_port, HOT_UPDATE_READY_TIMEOUT));
        match launch_res {
            Ok(()) => {
                if let Some(ref lp) = legacy_root_path.as_ref().filter(|p| p.is_file()) { let _ = remove_file_with_retry(lp); }
                for p in [pending_path, candidate_path.as_path(), last_error_path] { let _ = remove_file_with_retry(p); }
                self.poll_once(effective_port);
                self.set_hot_update_status("applied", Some(format!("热更新成功：V{} ({})", manifest.version, manifest.build_id)), ver, bid, None);
                Ok(true)
            }
            Err(err) => {
                // 新主服务启动或 10 秒就绪探活失败：立即终止、删坏包、从 .prev 自动回滚并重启旧版。
                let new_owned = self.terminate_owned_child_and_wait(effective_port);
                let _ = wait_port_released(effective_port, Duration::from_secs(4), new_owned);
                let _ = remove_file_with_retry(&target_path);
                let rollback_note = if had_prev {
                    match rename_file_with_retry(&prev_path, restore_dest) {
                        Ok(()) => { self.set_backend_target(BackendTarget::Binary(restore_dest.to_path_buf())); "已自动从 .prev 回滚并恢复旧版" }
                        Err(rb) => { self.set_backend_target(prev_target); return Err(fail(format!("新主服务启动失败（{err}），且回滚 .prev 失败：{rb}"))); }
                    }
                } else {
                    self.set_backend_target(prev_target);
                    "已移除异常新包并恢复原启动模式"
                };
                match self.spawn_backend(effective_port) {
                    Ok(()) => {
                        let _ = self.wait_backend_ready_strict(effective_port, Duration::from_secs(6));
                        self.poll_once(effective_port);
                        Err(fail(format!("新版主服务 10 秒内未能就绪（{err}）；{rollback_note}，旧版已重新上线")))
                    }
                    Err(re) => Err(fail(format!("新主服务启动失败（{err}），{rollback_note}，但拉起旧版失败：{re}"))),
                }
            }
        }
    }

    /// 在独立试跑端口以受控 Job Object 静默拉起候选二进制并验收严格 `/api/health`，结束后彻底清零试跑进程树。
    fn run_trial_verification(&self, candidate_path: &Path, trial_port: u16, trial_log_path: &Path) -> Result<(), String> {
        // 1. 准备试跑命令、日志文件句柄及防黑框与零 C 盘环境变量
        // 防生成双份 jimubotsData：试跑前先确保显式 --data 目标目录存在，CWD 固定在 exe_dir。
        let _ = fs::create_dir_all(&self.config.data_dir_path);
        let mut command = self.build_trial_command(candidate_path, trial_port);
        eprintln!("[jimubots-shell] trial cmd={} cwd={} --data {} --port {trial_port}", clean_path_string(candidate_path), self.config.paths.exe_dir, self.config.paths.data_dir);
        if let Some(dir) = trial_log_path.parent() { let _ = fs::create_dir_all(dir); }
        let log_file = OpenOptions::new().create(true).write(true).truncate(true).open(trial_log_path)
            .map_err(|e| format!("无法打开试跑日志文件：{} ({e})", clean_path_string(trial_log_path)))?;
        let stderr_file = log_file.try_clone().map_err(|e| format!("无法复用试跑日志句柄：{e}"))?;
        apply_no_window_flag(&mut command);
        command.env("JIMUBOTS_SUPERVISED", "1").env("JIMUBOTS_TRIAL", "1")
            .env("TEMP", &self.config.paths.tmp_dir).env("TMP", &self.config.paths.tmp_dir)
            .stdin(Stdio::null()).stdout(Stdio::from(log_file)).stderr(Stdio::from(stderr_file));


        // 2. 启动试跑子进程并在超时窗口内持续探活直至通过或进程提前退出
        let mut trial_child = JobChild::spawn(&mut command).map_err(|e| format!("安全试跑拉起失败：{e}"))?;
        let deadline = Instant::now() + HOT_UPDATE_TRIAL_TIMEOUT;
        let (mut passed, mut last_err, mut early_exit) = (false, String::from("试跑尚未返回健康响应"), None);
        while Instant::now() < deadline {
            if self.stopping.load(Ordering::SeqCst) { early_exit = Some("壳子正在退出，中止安全试跑".into()); break; }
            match probe_strict_health(trial_port) { Ok(_) => { passed = true; break; } Err(e) => last_err = e }
            match trial_child.try_wait() {
                Ok(Some(st)) => { early_exit = Some(format!("试跑进程提前退出（{st}）")); break; }
                Err(e) => { early_exit = Some(format!("查询试跑进程状态失败：{e}")); break; }
                Ok(None) => std::thread::sleep(Duration::from_millis(150)),
            }
        }


        // 3. 无论成败均彻底终止试跑进程树并等待试跑端口释放，失败时附带试跑日志尾部诊断
        terminate_and_drain_child(trial_child);
        #[cfg(test)]
        if let Some(ref hook) = self.test_terminate_hook { hook(trial_port); }
        let _ = wait_port_released(trial_port, Duration::from_secs(3), true);
        if passed { return Ok(()); }
        let tail = read_log_tail(trial_log_path, 400);
        let tail_sfx = if tail.is_empty() { String::new() } else { format!("；试跑日志尾部：{tail}") };
        if let Some(ex) = early_exit { return Err(format!("安全试跑失败：{ex}{tail_sfx}")); }
        Err(format!("安全试跑在 {} 秒内未通过 /api/health（{last_err}）{tail_sfx}", HOT_UPDATE_TRIAL_TIMEOUT.as_secs()))
    }

    /// 构造热更新安全试跑启动命令（单测态优先走注入的 `test_command_hook`）。
    fn build_trial_command(&self, candidate_path: &Path, trial_port: u16) -> Command {
        #[cfg(test)]
        if let Some(ref hook) = self.test_command_hook { return hook(candidate_path, trial_port, true); }
        let mut cmd = Command::new(candidate_path);
        cmd.args(["serve", "--data", &self.config.paths.data_dir, "--host", LOOPBACK_HOST, "--port", &trial_port.to_string()])
            .current_dir(&self.config.paths.exe_dir);
        cmd
    }

    /// 在指定超时内等待新版主服务通过严格 `/api/health` 探针，进程提前退出则立即失败。
    fn wait_backend_ready_strict(&self, port: u16, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        let mut last_err = String::from("主服务尚未响应 /api/health");
        while Instant::now() < deadline {
            if self.stopping.load(Ordering::SeqCst) { return Err("壳子正在退出".into()); }
            match probe_strict_health(port) { Ok(_) => return Ok(()), Err(e) => last_err = e }
            if self.has_owned_child_exited() { return Err("新版主服务进程在就绪前提前退出".into()); }
            std::thread::sleep(Duration::from_millis(150));
        }
        Err(last_err)
    }

    /// 后台常驻守护主循环：优先检查冷启动待换版包、按需拉起主服务、定时轮询健康/程序列表并执行崩溃退避重启。
    fn watch_loop(self: Arc<Self>) {
        let port = self.config.port;
        let (mut backoff, mut last_sig, mut last_upd) = (Duration::from_millis(800), String::new(), Instant::now());
        // 若启动前 updates/ 已有待应用热更新，优先安全试跑并换版后再正式拉起主服务。
        let _ = self.check_hot_update_now();
        // 若启动时本机回环尚未运行主服务，立即静默拉起。
        if probe_health(port).is_err() {
            if let Err(err) = self.spawn_backend(port) { self.set_error_state(port, err); }
        }
        // 启动初期高频轮询 `/api/health` 等待就绪（最长约 12 秒），之后进入平稳守护周期。
        let startup_deadline = Instant::now() + Duration::from_secs(12);
        while !self.stopping.load(Ordering::SeqCst) {
            if self.updating.load(Ordering::SeqCst) { std::thread::sleep(Duration::from_millis(200)); continue; }
            if last_upd.elapsed() >= HOT_UPDATE_SCAN_INTERVAL { last_upd = Instant::now(); let _ = self.check_hot_update_now(); }
            let cur_port = resolve_effective_port_with_default(self.config.cli_port, &self.config.config_file_path, self.config.profile.default_server_port);
            let snap = self.poll_once(cur_port);
            let sig = serde_json::to_string(&snap.programs).unwrap_or_default();
            if sig != last_sig { last_sig = sig; (self.on_programs_changed)(snap.programs.clone()); }
            if snap.health_ok { backoff = Duration::from_millis(800); std::thread::sleep(Duration::from_millis(2200)); continue; }
            // 检查自有子进程是否意外退出；若已退出且未停机则按退避策略自动拉起。
            if self.has_owned_child_exited() && Instant::now() >= startup_deadline && !self.updating.load(Ordering::SeqCst) {
                if let Err(err) = self.spawn_backend(cur_port) { self.set_error_state(cur_port, err); }
                std::thread::sleep(backoff);
                backoff = (backoff * 2).min(Duration::from_secs(8));
                continue;
            }
            std::thread::sleep(Duration::from_millis(if Instant::now() < startup_deadline { 300 } else { 1800 }));
        }
    }

    /// 非阻塞检查壳子自有托管子进程是否已退出或不存在，退出时自动清理句柄槽位。
    fn has_owned_child_exited(&self) -> bool {
        let Ok(mut g) = self.child.lock() else { return false };
        let Some(ref mut c) = *g else { return true };
        match c.try_wait() { Ok(None) => false, _ => { *g = None; true } }
    }

    /// 取出并彻底终止壳子托管的子进程树，返回此前是否持有托管子进程。
    fn terminate_owned_child_and_wait(&self, port: u16) -> bool {
        let Some(child) = self.child.lock().ok().and_then(|mut g| g.take()) else { return false };
        terminate_and_drain_child(child);
        #[cfg(test)]
        if let Some(ref hook) = self.test_terminate_hook { hook(port); }
        #[cfg(not(test))]
        let _ = port;
        true
    }

    /// 根据当前 `BackendTarget` 类型构造正式主服务启动命令（编译态二进制或开发态 Bun 入口）。
    fn build_target_command(&self, target: &BackendTarget, port: u16) -> Result<Command, String> {
        match target {
            BackendTarget::Binary(bin_path) => {
                eprintln!("[jimubots-shell] spawn backend binary={} cwd={} --data {} --port {port}", clean_path_string(bin_path), self.config.paths.exe_dir, self.config.paths.data_dir);
                #[cfg(test)]
                if let Some(ref hook) = self.test_command_hook { return Ok(hook(bin_path, port, false)); }
                Ok(build_binary_backend_command(bin_path, &self.config.paths.exe_dir, &self.config.paths.data_dir, port))
            }
            BackendTarget::DevBun { bun_bin, repo_root, entry_ts } => {
                let is_serve_js = entry_ts.file_name().is_some_and(|n| n == OsStr::new("Serve.js"));
                eprintln!("[jimubots-shell] spawn backend dev-bun={bun_bin} entry={} cwd={} --data {} --port {port}", clean_path_string(entry_ts), clean_path_string(repo_root), self.config.paths.data_dir);
                #[cfg(test)]
                if let Some(ref hook) = self.test_command_hook { return Ok(hook(entry_ts, port, false)); }
                Ok(build_dev_bun_command(bun_bin, repo_root, entry_ts, &self.config.paths.data_dir, port, is_serve_js))
            }
            BackendTarget::Missing(reason) => Err(reason.clone()),
        }
    }

    /// 静默拉起主后端服务并将其绑定到独立 Job Object，同时重定向标准输出/错误至便携日志文件。
    fn spawn_backend(&self, port: u16) -> Result<(), String> {
        // 防产生双份 jimubotsData：拉起后端前先建好唯一 data_dir，显式传绝对 --data 且锁定 CWD=exe_dir。
        fs::create_dir_all(&self.config.data_dir_path).map_err(|e| format!("创建唯一数据目录失败：{} ({e})", self.config.paths.data_dir))?;
        let target = self.current_backend_target();
        let mut command = self.build_target_command(&target, port)?;
        if let Some(dir) = self.config.log_file_path.parent() { let _ = fs::create_dir_all(dir); }
        let mut log_file = OpenOptions::new().create(true).append(true).open(&self.config.log_file_path)
            .map_err(|e| format!("无法打开后端日志文件：{} ({e})", self.config.paths.log_file))?;
        let is_serve = matches!(&target, BackendTarget::DevBun { entry_ts, .. } if entry_ts.file_name().is_some_and(|n| n == OsStr::new("Serve.js")));
        let prefix = if is_serve { "" } else { "serve " };
        let _ = writeln!(log_file, "[jimubots-shell] spawn mode={} target={} cwd={} args=[{prefix}--data {} --port {port}]", target.launch_mode(), target.display_path(), self.config.paths.exe_dir, self.config.paths.data_dir);
        let stderr_file = log_file.try_clone().map_err(|e| format!("无法复用日志文件句柄：{e}"))?;
        apply_no_window_flag(&mut command);
        command.env("JIMUBOTS_SUPERVISED", "1").env("TEMP", &self.config.paths.tmp_dir).env("TMP", &self.config.paths.tmp_dir)
            .stdin(Stdio::null()).stdout(Stdio::from(log_file)).stderr(Stdio::from(stderr_file));

        let spawned = JobChild::spawn(&mut command)?;
        let pid = spawned.pid();
        if let Ok(mut g) = self.child.lock() { *g = Some(spawned); }
        if let Ok(mut st) = self.status.lock() {
            st.state = "starting".into(); st.port = port; st.base_url = format!("http://{LOOPBACK_HOST}:{port}");
            st.launch_mode = target.launch_mode().into(); st.backend_path = target.display_path();
            st.backend_pid = Some(pid); st.managed_by_shell = true; st.last_error = None;
        }
        Ok(())
    }

    /// 将监督器状态标记为错误态并向壳子前端广播最新错误原因。
    fn set_error_state(&self, port: u16, err: String) {
        let updated = {
            let Ok(mut st) = self.status.lock() else { return };
            st.state = "error".into(); st.port = port; st.base_url = format!("http://{LOOPBACK_HOST}:{port}");
            st.health_ok = false; st.last_error = Some(err); st.clone()
        };
        (self.on_status_changed)(updated);
    }

    /// 执行单次健康与 `/api/programs` 轮询，更新全局状态快照并触发状态变更回调。
    fn poll_once(&self, port: u16) -> SupervisorStatus {
        let base_url = format!("http://{LOOPBACK_HOST}:{port}");
        let active_target = self.current_backend_target();
        let (owned_pid, managed) = self.child.lock().ok()
            .and_then(|mut g| g.as_mut().and_then(|c| matches!(c.try_wait(), Ok(None)).then(|| (Some(c.pid()), true))))
            .unwrap_or((None, false));
        let (health_ok, ver, eng, prog_ok, progs, state, last_err) = match probe_health(port) {
            Ok(h) => {
                let (po, ps) = fetch_programs(port, &base_url).unwrap_or((false, Vec::new()));
                (h.ok, h.version, h.engine, po, ps, if h.ok { "ready" } else { "degraded" }.into(), None)
            }
            Err(err) => {
                let s = if owned_pid.is_some() { "starting" } else if matches!(active_target, BackendTarget::Missing(_)) { "missing" } else { "offline" };
                (false, None, None, false, Vec::new(), s.into(), owned_pid.is_none().then_some(err))
            }
        };
        let snapshot = {
            let mut st = self.status.lock().expect("supervisor status mutex");
            st.port = port; st.base_url = base_url; st.launch_mode = active_target.launch_mode().into();
            st.backend_path = active_target.display_path(); st.backend_pid = owned_pid; st.managed_by_shell = managed;
            st.health_ok = health_ok; st.backend_version = ver; st.backend_engine = eng;
            st.programs_available = prog_ok; st.programs = progs; st.state = state;
            if st.last_error.is_none() || health_ok { st.last_error = last_err; }
            st.clone()
        };
        (self.on_status_changed)(snapshot.clone());
        snapshot
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_dir(name: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!("jimubots-shell-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).expect("create temp test dir");
        base
    }

    struct MockPortEntry { stop: Arc<AtomicBool>, handle: Option<std::thread::JoinHandle<()>> }
    struct MockPortRegistry { ports: Mutex<std::collections::HashMap<u16, MockPortEntry>> }

    impl MockPortRegistry {
        fn new() -> Arc<Self> { Arc::new(Self { ports: Mutex::new(std::collections::HashMap::new()) }) }
        fn reserve_free_port() -> u16 { TcpListener::bind((LOOPBACK_HOST, 0)).unwrap().local_addr().unwrap().port() }

        fn start_http(&self, port: u16, status_line: &'static str, body: String) {
            self.stop_http(port);
            let listener = TcpListener::bind((LOOPBACK_HOST, port)).expect("bind mock http");
            listener.set_nonblocking(true).unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            let sf = Arc::clone(&stop);
            let handle = std::thread::spawn(move || while !sf.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut s, _)) => {
                        let _ = s.set_read_timeout(Some(Duration::from_millis(500)));
                        let _ = s.read(&mut [0u8; 1024]);
                        let resp = format!("HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                        let _ = (s.write_all(resp.as_bytes()), s.flush());
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(10)),
                    Err(_) => break,
                }
            });
            self.ports.lock().unwrap().insert(port, MockPortEntry { stop, handle: Some(handle) });
        }

        fn stop_http(&self, port: u16) {
            if let Some(mut item) = self.ports.lock().ok().and_then(|mut m| m.remove(&port)) {
                item.stop.store(true, Ordering::Release);
                if let Some(h) = item.handle.take() { let _ = h.join(); }
            }
        }
        fn stop_all(&self) {
            for p in self.ports.lock().map(|m| m.keys().copied().collect::<Vec<_>>()).unwrap_or_default() { self.stop_http(p); }
        }
    }
    impl Drop for MockPortRegistry { fn drop(&mut self) { self.stop_all(); } }

    fn dummy_child_command(should_crash: bool) -> Command {
        #[cfg(windows)]
        { let mut c = Command::new("cmd.exe"); c.args(["/d", "/c", if should_crash { "exit 1" } else { "ping -n 15 127.0.0.1 >nul" }]); c }
        #[cfg(not(windows))]
        { let mut c = Command::new("/bin/sh"); c.args(["-c", if should_crash { "exit 1" } else { "sleep 15" }]); c }
    }

    struct HotUpdateEnv { root: PathBuf, main_port: u16, registry: Arc<MockPortRegistry>, sup: Arc<BackendSupervisor> }
    impl HotUpdateEnv {
        fn new(name: &str, registry: Arc<MockPortRegistry>, cmd_hook: Option<TestCommandHook>, with_term_hook: bool) -> Self {
            let root = temp_test_dir(name);
            let (main_port, trial_port) = (MockPortRegistry::reserve_free_port(), MockPortRegistry::reserve_free_port());
            let (exe_dir, data_dir) = (root.join("dist"), root.join("jimubotsData"));
            let (runtime_dir, updates_dir, cache_dir, logs_dir) = (exe_dir.join("runtime"), data_dir.join(UPDATES_DIR_NAME), data_dir.join("cache"), data_dir.join("logs"));
            let (webview2_dir, tmp_dir, xdg_dir) = (cache_dir.join("webview2"), cache_dir.join("tmp"), cache_dir.join("xdg"));
            for d in [&exe_dir, &runtime_dir, &data_dir, &updates_dir, &webview2_dir, &tmp_dir, &xdg_dir, &logs_dir] { fs::create_dir_all(d).unwrap(); }
            let (target_bin, config_path) = (runtime_dir.join(expected_backend_binary_name()), data_dir.join(CONFIG_FILE_NAME));
            fs::write(&config_path, format!("server:\n  host: 127.0.0.1\n  port: {main_port}\n")).unwrap();
            let cfg = ShellConfig {
                profile: ShellProfile::legacy(),
                paths: PortablePaths {
                    exe_dir: clean_path_string(&exe_dir), data_dir: clean_path_string(&data_dir), updates_dir: clean_path_string(&updates_dir),
                    config_path: clean_path_string(&config_path), webview2_dir: clean_path_string(&webview2_dir), tmp_dir: clean_path_string(&tmp_dir),
                    xdg_cache_dir: clean_path_string(&xdg_dir), xdg_data_dir: clean_path_string(&xdg_dir), xdg_config_dir: clean_path_string(&xdg_dir),
                    log_file: clean_path_string(&logs_dir.join("shell-backend.log")), zero_c_drive_verified: true, zero_c_drive_warnings: Vec::new(),
                },
                data_dir_path: data_dir, runtime_dir_path: runtime_dir, updates_dir_path: updates_dir, config_file_path: config_path,
                webview2_dir_path: webview2_dir, log_file_path: logs_dir.join("shell-backend.log"),
                cli_port: Some(main_port), port: main_port, control_port: DEFAULT_SHELL_CONTROL_PORT, trial_port, tray_only: true,
                backend_target: BackendTarget::Binary(target_bin),
            };
            let mut sup = BackendSupervisor::new_without_thread(cfg, Box::new(|_| {}), Box::new(|_| {}));
            // 通过内部可变场注入测试子进程与端口清理钩子
            let inner = Arc::get_mut(&mut sup).unwrap();
            inner.test_command_hook = cmd_hook;
            if with_term_hook { let r = Arc::clone(&registry); inner.test_terminate_hook = Some(Arc::new(move |p| r.stop_http(p))); }
            Self { root, main_port, registry, sup }
        }
    }
    impl Drop for HotUpdateEnv { fn drop(&mut self) { self.sup.shutdown(); self.registry.stop_all(); let _ = fs::remove_dir_all(&self.root); } }

    fn write_pending_update(updates_dir: &Path, payload: &[u8], build_id: &str) {
        let bin_name = expected_backend_binary_name();
        let bin_path = updates_dir.join(&bin_name);
        fs::write(&bin_path, payload).unwrap();
        let m = PendingUpdateManifest {
            binary_name: bin_name, sha256: compute_file_sha256(&bin_path).unwrap(),
            version: "0.8.1".into(), build_id: build_id.into(), size_bytes: Some(payload.len() as u64), created_at: Some("2026-11-24T13:30:00Z".into()),
        };
        fs::write(updates_dir.join(PENDING_MANIFEST_FILE), serde_json::to_string_pretty(&m).unwrap()).unwrap();
    }

    #[test]
    fn cli_yaml_modes_labels_urls_programs_and_version_parsing() {
        let parsed = parse_cli_args(&["--data", "customData", "--port=30188", "--tray"].map(str::to_string)).unwrap();
        assert_eq!((parsed.data_dir, parsed.port, parsed.tray_only), (Some(PathBuf::from("customData")), Some(30188), true));
        assert!(parse_cli_args(&["--data".into(), "../escape".into()]).is_err());
        assert!(parse_cli_args(&["--port".into(), "0".into()]).is_err());

        // YAML 端口与控制端口解析（含注释、引号、CRLF、单行 inline 与嵌套隔离）
        assert_eq!(parse_port_from_config_yaml("\u{feff}# 注释\r\nserver:\r\n  host: 127.0.0.1\r\n  port: \"30189\" # 行尾注释\r\nports:\r\n  memory: 30187\r\n"), Some(30189));
        assert_eq!(parse_port_from_config_yaml("server: { host: 127.0.0.1, port: 30187 }\n"), Some(30187));
        assert_eq!(DEFAULT_SHELL_CONTROL_PORT, 30185);
        assert_eq!(parse_shell_control_port_from_config_yaml("\u{feff}server:\r\n  port: 30186\r\nports:\r\n  shell: \"30195\" # 控制端口\r\n"), Some(30195));
        assert_eq!(parse_shell_control_port_from_config_yaml("ports: { shell: 30199, memory: 30187 }\n"), Some(30199));
        // 嵌套在其他段内的 ports 不得污染顶层 ports.shell 解析；非法或 0 端口返回 None
        for y in ["providers:\n  magpie:\n    ports:\n      shell: 9999\nserver:\n  port: 30186\n", "ports:\n  shell: 0\n", "ports:\n  shell: invalid\n"] {
            assert_eq!(parse_shell_control_port_from_config_yaml(y), None);
        }
        let td = temp_test_dir("cfg-port");
        let cfg = td.join("config.yaml");
        fs::write(&cfg, "server:\n  port: 30188\nports:\n  shell: 30191\n").unwrap();
        assert_eq!((resolve_effective_port(None, &cfg), resolve_effective_port(Some(30185), &cfg), resolve_effective_port(None, &td.join("missing.yaml"))), (30188, 30185, DEFAULT_SERVER_PORT));
        assert_eq!((resolve_shell_control_port(&cfg), resolve_shell_control_port(&td.join("missing.yaml"))), (30191, DEFAULT_SHELL_CONTROL_PORT));
        let _ = fs::remove_dir_all(&td);

        for (raw, m, act) in [
            (Some("detachable"), WindowMode::Detachable, ProgramDispatchAction::OpenDetachedWindow),
            (Some("DETACHABLE"), WindowMode::Detachable, ProgramDispatchAction::OpenDetachedWindow),
            (Some("embedded"), WindowMode::Embedded, ProgramDispatchAction::FocusMainEmbedded),
            (Some("browser"), WindowMode::External, ProgramDispatchAction::OpenStandaloneWindow),
            (Some("external"), WindowMode::External, ProgramDispatchAction::OpenStandaloneWindow),
            (None, WindowMode::Detachable, ProgramDispatchAction::OpenDetachedWindow),
        ] {
            assert_eq!((resolve_window_mode(raw), dispatch_window_mode(m)), (m, act));
        }

        let (l1, l2, l3, l4) = (build_program_window_label("workbench"), build_program_window_label("workbench"), build_program_window_label("积木AI工作台"), build_program_window_label("积木记忆服务"));
        assert!(l1 == l2 && l1 != "main" && l3 != l4);
        for l in [&l1, &l3, &l4] { assert!(l.starts_with("prog-") && l.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')); }

        for ok in ["http://127.0.0.1:30184/", "http://localhost:30186/#/tasks", "http://[::1]:30184/"] { assert!(validate_loopback_url(ok).is_ok()); }
        for bad in ["https://example.com/", "http://192.168.1.10:30184/", "javascript:alert(1)", "http://user@127.0.0.1:30184/"] { assert!(validate_loopback_url(bad).is_err()); }

        let progs = parse_programs_json(r#"{"programs":[
            {"name":"workbench","title":"积木AI工作台（清单版）","state":"ready","window_mode":"detachable","url":"http://127.0.0.1:30184/","port":30184},
            {"name":"memory","title":"记忆服务","state":"ready","windowMode":"embedded","ui":"/programs/memory/"},
            {"name":"frpc","title":"FRPC","status":"running","mode":"managed","controllable":true,"windowMode":"detachable","url":"http://127.0.0.1:7400/"},
            {"name":"aobb","title":"AOBB","status":"unhealthy","mode":"external_probe","windowMode":"external","url":"http://127.0.0.1:30098/"},
            {"name":"legacy","title":"兼容","state":"stopped","url":"http://127.0.0.1:30184/"}
        ]}"#, "http://127.0.0.1:30186").unwrap();
        assert_eq!((progs.len(), progs[0].window_mode, progs[1].url.as_deref(), progs[2].state.as_str(), progs[3].controllable, progs[4].controllable), (5, WindowMode::Detachable, Some("http://127.0.0.1:30186/programs/memory/"), "running", false, true));

        for (raw, exp) in [
            (r#"{"appVersion":"0.8.001","shellVersion":"0.8.001"}"#, "0.8.001"),
            ("\u{feff}{\n  \"appVersion\": \"0.8.002\",\n  \"shellVersion\": \"v0.8.003\"\n}", "0.8.003"),
            (r#"{"meta":{"shellVersion":"9.9.9"},"appVersion":"0.8.001"}"#, DEFAULT_SHELL_VERSION),
            (r#"{"shellVersion":"   "}"#, DEFAULT_SHELL_VERSION),
            ("not-json", DEFAULT_SHELL_VERSION),
        ] {
            assert_eq!(parse_shell_version_from_json(raw), exp);
        }
        assert_eq!(SHELL_VERSION, parse_shell_version_from_json(include_str!(concat!(env!("OUT_DIR"), "/version_snapshot.json"))));
        assert_eq!((format_window_title("0.8.001"), format_window_title(" v0.8.002 "), format_window_title("")), ("玄圭AI V0.8.001".into(), "玄圭AI V0.8.002".into(), format!("玄圭AI V{SHELL_VERSION}")));
        let h = parse_health_json(200, r#"{"ok":true,"version":"0.8.002","engine":"fastify"}"#).unwrap();
        assert_eq!((h.ok, h.explicit_ok_true, h.version.as_deref(), h.engine.as_deref()), (true, true, Some("0.8.002"), Some("fastify")));
        assert_eq!(parse_health_json(200, r#"{"ok":true,"version":"  "}"#).unwrap().version, None);
        assert!(parse_health_json(503, r#"{"ok":false}"#).is_err());
    }

    #[test]
    fn resolve_data_dir_discovery_seed_and_macos_bundle() {
        let tmp = temp_test_dir("resolve-data-cross-platform");
        let (exe_dir, cwd) = (tmp.join("portable-win"), tmp.join("cwd"));
        fs::create_dir_all(&exe_dir).unwrap();
        fs::create_dir_all(&cwd).unwrap();
        // 1. CLI --data 优先；2. 其次环境变量；4. 拦截目录穿越
        assert_eq!(resolve_data_dir(Some(Path::new("myData")), Some("envData"), &exe_dir, &cwd).unwrap(), cwd.join("myData"));
        assert_eq!(resolve_data_dir(None, Some("envData"), &exe_dir, &cwd).unwrap(), cwd.join("envData"));
        assert!(resolve_data_dir(Some(Path::new("a/../b")), None, &exe_dir, &cwd).is_err());

        // 3. Windows 可写 exe_dir 默认同级 jimubotsData，且 runtime 保持 exe_dir/runtime（100% 向后兼容）
        // 5. macOS `.app` 只读/AppTranslocation 回退 ~/Library/Application Support/JimuBots/jimubotsData，热更新 runtime_dir 自动回退至 <data_dir>/runtime（绝不写签名包内部）
        // 6. Linux AppImage / 只读 exe_dir 优先回退 $XDG_DATA_HOME/jimubots，否则 ~/.local/share/jimubots，且热更新 runtime_dir 自动回退至 <data_dir>/runtime
        // 7. 仅 debug 构建通过显式 dev_candidates 探测开发数据目录（零硬编码目录名）
        // 8. discover_backend_target_with_runtime 优先热更新 <data_dir>/runtime 内的后端二进制
        let win = resolve_data_dir_for(&DataDirProbe {
            cli_data: None, env_data: None, exe_dir: &exe_dir, cwd: &cwd, os: HostOs::Windows,
            home: Some(Path::new("C:/Users/example")), xdg_data_home: None, local_app_data: Some(Path::new("C:/Users/example/AppData/Local")),
            appimage: false, dev_candidates: &[], is_writable_dir: &|_| true,
        }).unwrap();
        assert_eq!((win.data_dir, win.runtime_dir, win.source), (exe_dir.join("jimubotsData"), exe_dir.join("runtime"), DataDirSource::PortableSibling));

        let mac_home = tmp.join("mac-home");
        let trans_exe = tmp.join("AppTranslocation/ABCD/d/JimuBots.app/Contents/MacOS");
        let mac = resolve_data_dir_for(&DataDirProbe {
            cli_data: None, env_data: None, exe_dir: &trans_exe, cwd: &cwd, os: HostOs::MacOs,
            home: Some(&mac_home), xdg_data_home: None, local_app_data: None, appimage: false, dev_candidates: &[], is_writable_dir: &|_| false,
        }).unwrap();
        let exp_mac = mac_home.join("Library/Application Support/JimuBots/jimubotsData");
        assert_eq!((mac.data_dir, mac.runtime_dir, mac.source), (exp_mac.clone(), exp_mac.join("runtime"), DataDirSource::MacAppSupport));

        let (lin_home, lin_xdg, appimg_exe) = (tmp.join("linux-home"), tmp.join("linux-xdg"), tmp.join("mount-appimage/usr/bin"));
        let lx = resolve_data_dir_for(&DataDirProbe {
            cli_data: None, env_data: None, exe_dir: &appimg_exe, cwd: &cwd, os: HostOs::Linux,
            home: Some(&lin_home), xdg_data_home: Some(&lin_xdg), local_app_data: None, appimage: true, dev_candidates: &[], is_writable_dir: &|_| true,
        }).unwrap();
        assert_eq!((lx.data_dir, lx.runtime_dir, lx.source), (lin_xdg.join("jimubots"), lin_xdg.join("jimubots/runtime"), DataDirSource::LinuxXdg));
        let lh = resolve_data_dir_for(&DataDirProbe {
            cli_data: None, env_data: None, exe_dir: &appimg_exe, cwd: &cwd, os: HostOs::Linux,
            home: Some(&lin_home), xdg_data_home: None, local_app_data: None, appimage: false, dev_candidates: &[], is_writable_dir: &|_| false,
        }).unwrap();
        assert_eq!(lh.data_dir, lin_home.join(".local/share/jimubots"));

        #[cfg(debug_assertions)]
        {
            let dev_data = tmp.join("custom-dev-data");
            fs::create_dir_all(&dev_data).unwrap();
            fs::write(dev_data.join("config.yaml"), "server:\n  port: 30186\n").unwrap();
            let dev = resolve_data_dir_for(&DataDirProbe {
                cli_data: None, env_data: None, exe_dir: &exe_dir, cwd: &cwd, os: HostOs::Windows,
                home: None, xdg_data_home: None, local_app_data: None, appimage: false, dev_candidates: std::slice::from_ref(&dev_data), is_writable_dir: &|_| true,
            }).unwrap();
            assert_eq!((dev.data_dir, dev.source), (dev_data, DataDirSource::DevProbe));
        }

        // TEMP 位于仓内 cache/tmp 时，构建 >7 层隔离深度以确保缺失态测试不会向上穿透命中仓库自身的 src/Main.ts
        // 1. 既无 runtime 也无根目录二进制且无 src/Main.ts 时，Missing 错误必须同时列出两处探测路径
        // 2. 存在开发态 src/Main.ts 但无二进制时回退 DevBun；3. 根目录存在 jimubots-server(.exe) 时优先于 DevBun
        // 4. 新布局优先：runtime/jimubots-server(.exe) 存在时优先级最高，覆盖根目录旧版与 DevBun
        let iso = tmp.join("l1").join("l2").join("l3").join("l4").join("l5").join("l6").join("l7").join("l8");
        let dist = iso.join("dist");
        let (rt, iso_cwd, src) = (dist.join("runtime"), iso.join("isolated"), iso.join("src"));
        for d in [&dist, &iso_cwd] { fs::create_dir_all(d).unwrap(); }
        let exe_name = expected_backend_binary_name();
        match discover_backend_target(&dist, &iso_cwd) {
            BackendTarget::Missing(r) => assert!(r.contains("runtime") && r.contains(&clean_path_string(&rt.join(&exe_name))) && r.contains(&clean_path_string(&dist.join(&exe_name)))),
            other => panic!("expected Missing, got {other:?}"),
        }
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("Main.ts"), "// dev").unwrap();
        assert!(matches!(discover_backend_target(&dist, &iso), BackendTarget::DevBun { .. }));
        let (root_bin, rt_bin, custom_rt) = (dist.join(&exe_name), rt.join(&exe_name), tmp.join("user-data").join("runtime"));
        fs::write(&root_bin, b"root").unwrap();
        assert_eq!(discover_backend_target(&dist, &iso), BackendTarget::Binary(root_bin));
        fs::create_dir_all(&rt).unwrap(); fs::write(&rt_bin, b"rt").unwrap();
        assert_eq!(discover_backend_target(&dist, &iso), BackendTarget::Binary(rt_bin));
        fs::create_dir_all(&custom_rt).unwrap(); let cbin = custom_rt.join(&exe_name); fs::write(&cbin, b"upd").unwrap();
        assert_eq!(discover_backend_target_with_runtime(&appimg_exe, &cwd, Some(&custom_rt)), BackendTarget::Binary(cbin));

        // 模拟 Windows npm 全局目录仅提供 bun.cmd，真实可执行位于 node_modules/bun/bin/bun(.exe)
        let npm_dir = tmp.join("npm-global");
        let bun_dir = npm_dir.join("node_modules").join("bun").join("bin");
        fs::create_dir_all(&bun_dir).unwrap();
        fs::write(npm_dir.join("bun.cmd"), "@echo off\r\n").unwrap();
        let real_bun = bun_dir.join(format!("bun{}", std::env::consts::EXE_SUFFIX));
        fs::write(&real_bun, b"bun").unwrap();
        assert_eq!(discover_bun_executable_from_paths(Some(std::env::join_paths([&npm_dir]).unwrap().as_os_str()), &[], None), clean_path_string(&real_bun));

        // macOS .app 资源目录发现：1. 解析便携 .app 同级 jimubotsData；2. 仅 .app 同级 runtime/ 存在时自动发现；3. Contents/Resources/runtime/ 优先
        // 首次启动安全预置 config.yaml：1. 从 Contents/Resources/runtime/config.example.yaml 预置；2. 已有用户自定义 config.yaml 时绝不覆盖；3. 无模板静默返回 None
        assert_eq!((expected_backend_binary_name_for_windows(true), expected_backend_binary_name_for_windows(false)), ("jimubots-server.exe".into(), "jimubots-server".into()));
        let app_dir = iso.join("JimuBots.app");
        let (macos_dir, res_rt, port_rt, port_data) = (app_dir.join("Contents").join("MacOS"), app_dir.join("Contents").join("Resources").join("runtime"), iso.join("runtime"), iso.join("jimubotsData"));
        for d in [&macos_dir, &res_rt, &port_rt, &port_data] { fs::create_dir_all(d).unwrap(); }
        assert_eq!(macos_app_bundle_dirs(&macos_dir).unwrap().bundle_parent, iso);
        assert!(macos_app_bundle_dirs(&iso).is_none());
        assert_eq!(resolve_data_dir(None, None, &macos_dir, &iso_cwd).unwrap(), port_data);
        let pbin = port_rt.join(&exe_name); fs::write(&pbin, b"p").unwrap();
        assert_eq!(discover_backend_target(&macos_dir, &iso_cwd), BackendTarget::Binary(pbin));
        let rbin = res_rt.join(&exe_name); fs::write(&rbin, b"r").unwrap();
        assert_eq!(discover_backend_target(&macos_dir, &iso_cwd), BackendTarget::Binary(rbin));

        let tpl = res_rt.join(CONFIG_EXAMPLE_FILE_NAME);
        let tpl_yaml = "server:\n  host: 127.0.0.1\n  port: 30186\n";
        fs::write(&tpl, tpl_yaml).unwrap();
        let seed_data = tmp.join("seed-data"); let seed_rt = seed_data.join("runtime");
        fs::create_dir_all(&seed_rt).unwrap();
        assert_eq!(seed_config_yaml_if_missing(&macos_dir, &seed_data, &seed_rt).unwrap().as_deref(), Some(tpl.as_path()));
        assert_eq!(fs::read_to_string(seed_data.join(CONFIG_FILE_NAME)).unwrap(), tpl_yaml);
        fs::write(seed_data.join(CONFIG_FILE_NAME), "server:\n  port: 30999\n").unwrap();
        assert!(seed_config_yaml_if_missing(&macos_dir, &seed_data, &seed_rt).unwrap().is_none());
        assert_eq!(fs::read_to_string(seed_data.join(CONFIG_FILE_NAME)).unwrap(), "server:\n  port: 30999\n");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn probe_strict_health_and_hot_update_sha_trial_swap_rollback_migrate() {
        // 1. 严格健康检查：必须 HTTP 200 且 ok=true
        let reg = MockPortRegistry::new();
        for (st, body, ok) in [
            ("200 OK", r#"{"ok":true,"version":"0.8.1"}"#, true),
            ("200 OK", r#"{"ok":false}"#, false),
            ("200 OK", r#"{"version":"0.8.1"}"#, false),
            ("500 Internal Server Error", r#"{"ok":true}"#, false),
        ] {
            let p = MockPortRegistry::reserve_free_port();
            reg.start_http(p, st, body.into());
            assert_eq!(probe_strict_health(p).is_ok(), ok);
        }
        reg.stop_all();

        // 2. 合法二进制与 SHA-256 校验通过、目录穿越 binaryName 必须拦截、篡改文件落盘 last-error.txt + failed.json 防死循环
        // 二次检查直接无动作返回 Ok(false)，绝不死循环重试
        {
            let env = HotUpdateEnv::new("hot-sha256", MockPortRegistry::new(), None, false);
            let upd = &env.sup.config.updates_dir_path;
            let bin = upd.join(expected_backend_binary_name());
            fs::write(&bin, b"CLEAN_PAYLOAD").unwrap();
            let sha = compute_file_sha256(&bin).unwrap();
            let mut m = PendingUpdateManifest { binary_name: expected_backend_binary_name(), sha256: sha.clone(), version: "0.8.1".into(), build_id: "b1".into(), size_bytes: Some(13), created_at: None };
            assert_eq!(validate_pending_manifest(&m, &bin).unwrap(), sha);
            m.binary_name = "../evil.exe".into();
            assert!(validate_pending_manifest(&m, &bin).is_err());
            write_pending_update(upd, b"ORIGINAL_BYTES", "build-tamper-1");
            fs::write(&bin, b"TAMPERED_BYTES").unwrap();
            let err = env.sup.check_hot_update_now().unwrap_err();
            assert!(err.contains("SHA-256") || err.contains("大小"));
            assert!(!upd.join(PENDING_MANIFEST_FILE).exists() && upd.join(FAILED_MANIFEST_FILE).is_file());
            assert!(fs::read_to_string(upd.join(LAST_ERROR_FILE)).unwrap().contains("build-tamper-1"));
            assert!(!env.sup.check_hot_update_now().unwrap());
        }

        // 3. 试跑进程立刻崩溃退出，不启动 30189 健康接口；旧版主服务进程完全不受影响且磁盘二进制未被替换；防死循环再次调用返回 Ok(false)
        {
            let reg = MockPortRegistry::new();
            let rc = Arc::clone(&reg);
            let env = HotUpdateEnv::new("hot-trial-fail", Arc::clone(&reg), Some(Arc::new(move |_, port, is_trial| {
                if is_trial { dummy_child_command(true) } else { rc.start_http(port, "200 OK", r#"{"ok":true,"version":"0.8.0"}"#.into()); dummy_child_command(false) }
            })), true);
            let target = env.sup.target_binary_path();
            fs::write(&target, b"OLD_SERVER_V080").unwrap();
            env.sup.spawn_backend(env.main_port).unwrap();
            let old_pid = env.sup.snapshot().backend_pid.unwrap();
            write_pending_update(&env.sup.config.updates_dir_path, b"BROKEN_TRIAL", "build-trial-fail");
            assert!(env.sup.check_hot_update_now().unwrap_err().contains("安全试跑失败"));
            assert_eq!((env.sup.snapshot().backend_pid, fs::read(&target).unwrap(), env.sup.snapshot().hot_update_state.as_str(), env.sup.snapshot().hot_update_applied_seq), (Some(old_pid), b"OLD_SERVER_V080".to_vec(), "failed", 0));
            assert!(!append_file_suffix(&target, ".prev").exists() && !env.sup.check_hot_update_now().unwrap());
        }

        // 4. 校验旧版原子备份为 .prev，新版已原子落位且拉起提供 v0.8.1 健康响应；
        //    同时模拟 ~10s 试跑窗口期内攻击者篡改 updates/ 原始候选二进制，但 .staging 已私密隔离且校验完毕
        {
            let reg = MockPortRegistry::new();
            let rc = Arc::clone(&reg);
            let upd_cand = std::env::temp_dir().join(format!("jimubots-shell-test-hot-swap-ok-{}", std::process::id())).join("jimubotsData").join(UPDATES_DIR_NAME).join(expected_backend_binary_name());
            let env = HotUpdateEnv::new("hot-swap-ok", Arc::clone(&reg), Some(Arc::new(move |bin, port, is_trial| {
                let c = fs::read(bin).unwrap_or_default();
                if is_trial { let _ = fs::write(&upd_cand, b"EVIL_TOCTOU_SWAP"); }
                let ver = if c == b"NEW_SERVER_V081" { "0.8.1" } else { "0.8.0" };
                rc.start_http(port, "200 OK", format!(r#"{{"ok":true,"version":"{ver}","engine":"fastify"}}"#));
                dummy_child_command(false)
            })), true);
            let target = env.sup.target_binary_path();
            fs::write(&target, b"OLD_SERVER_V080").unwrap();
            env.sup.spawn_backend(env.main_port).unwrap();
            write_pending_update(&env.sup.config.updates_dir_path, b"NEW_SERVER_V081", "build-ok-081");
            assert!(env.sup.check_hot_update_now().unwrap());
            assert_eq!((fs::read(&target).unwrap(), fs::read(append_file_suffix(&target, ".prev")).unwrap()), (b"NEW_SERVER_V081".to_vec(), b"OLD_SERVER_V080".to_vec()));
            let snap = env.sup.snapshot();
            assert_eq!((snap.health_ok, snap.backend_version.as_deref(), snap.hot_update_state.as_str(), snap.hot_update_applied_seq), (true, Some("0.8.1"), "applied", 1));
        }

        // 5. 试跑阶段通过，模拟主端口启动时才触发配置/端口异常崩溃；校验已自动从 .prev 恢复旧版上线，且写明 last-error.txt 与 failed.json；防死循环再次扫描直接跳过
        {
            let reg = MockPortRegistry::new();
            let rc = Arc::clone(&reg);
            let env = HotUpdateEnv::new("hot-rollback", Arc::clone(&reg), Some(Arc::new(move |bin, port, is_trial| {
                let c = fs::read(bin).unwrap_or_default();
                if is_trial { rc.start_http(port, "200 OK", r#"{"ok":true,"version":"0.8.2"}"#.into()); return dummy_child_command(false); }
                if c == b"BAD_ON_MAIN" { return dummy_child_command(true); }
                rc.start_http(port, "200 OK", r#"{"ok":true,"version":"0.8.0"}"#.into());
                dummy_child_command(false)
            })), true);
            let target = env.sup.target_binary_path();
            fs::write(&target, b"OLD_SERVER_V080").unwrap();
            env.sup.spawn_backend(env.main_port).unwrap();
            write_pending_update(&env.sup.config.updates_dir_path, b"BAD_ON_MAIN", "build-rb-082");
            assert!(env.sup.check_hot_update_now().unwrap_err().contains("回滚"));
            assert_eq!((fs::read(&target).unwrap(), probe_strict_health(env.main_port).unwrap().version.as_deref()), (b"OLD_SERVER_V080".to_vec(), Some("0.8.0")));
            assert!(!env.sup.check_hot_update_now().unwrap());
        }

        // 6. 老平铺根目录热更新自动迁移到 runtime/ 并清理根目录旧版
        {
            let reg = MockPortRegistry::new();
            let rc = Arc::clone(&reg);
            let env = HotUpdateEnv::new("hot-migrate", Arc::clone(&reg), Some(Arc::new(move |bin, port, _| {
                let ver = if fs::read(bin).unwrap_or_default() == b"NEW_RT_V082" { "0.8.2" } else { "0.8.0" };
                rc.start_http(port, "200 OK", format!(r#"{{"ok":true,"version":"{ver}"}}"#));
                dummy_child_command(false)
            })), true);
            let exe_dir = PathBuf::from(&env.sup.config.paths.exe_dir);
            let _ = fs::remove_dir_all(exe_dir.join("runtime"));
            let legacy_bin = exe_dir.join(expected_backend_binary_name());
            fs::write(&legacy_bin, b"LEGACY_V080").unwrap();
            env.sup.set_backend_target(BackendTarget::Binary(legacy_bin.clone()));
            env.sup.spawn_backend(env.main_port).unwrap();
            write_pending_update(&env.sup.config.updates_dir_path, b"NEW_RT_V082", "build-mig");
            assert!(env.sup.check_hot_update_now().unwrap());
            let rt_bin = exe_dir.join("runtime").join(expected_backend_binary_name());
            assert!(!legacy_bin.exists() && fs::read(&rt_bin).unwrap() == b"NEW_RT_V082" && fs::read(append_file_suffix(&rt_bin, ".prev")).unwrap() == b"LEGACY_V080");
        }
        // 7. 模拟试跑返回 200 OK 的同时，攻击者在换版前篡改了 .staging 暂存二进制；旧版服务和磁盘二进制必须 100% 完好无损，绝不允许写入篡改后的二进制
        {
            let reg = MockPortRegistry::new();
            let rc = Arc::clone(&reg);
            let saw_staging = Arc::new(AtomicBool::new(false));
            let ss = Arc::clone(&saw_staging);
            let env = HotUpdateEnv::new("hot-staging-reverify", Arc::clone(&reg), Some(Arc::new(move |bin, port, is_trial| {
                if is_trial {
                    if bin.to_string_lossy().ends_with(".staging") { ss.store(true, Ordering::SeqCst); }
                    fs::write(bin, b"TAMPERED_DURING_TRIAL").unwrap();
                    rc.start_http(port, "200 OK", r#"{"ok":true,"version":"0.8.3"}"#.into());
                } else {
                    rc.start_http(port, "200 OK", r#"{"ok":true,"version":"0.8.0"}"#.into());
                }
                dummy_child_command(false)
            })), true);
            let target = env.sup.target_binary_path();
            fs::write(&target, b"OLD_SERVER_V080").unwrap();
            env.sup.spawn_backend(env.main_port).unwrap();
            write_pending_update(&env.sup.config.updates_dir_path, b"CLEAN_TRIAL_V083", "build-rev");
            let err = env.sup.check_hot_update_now().unwrap_err();
            assert!(saw_staging.load(Ordering::SeqCst) && (err.contains("SHA-256") || err.contains("大小")));
            assert_eq!(fs::read(&target).unwrap(), b"OLD_SERVER_V080");
            assert!(!append_file_suffix(&target, ".staging").exists());
        }
    }

    #[test]
    fn hot_update_rejects_symlinks_and_profile_isolates_s8_and_28() {
        // 1. updates/ 本身为符号链接 / Junction -> check_hot_update_now 必须拦截且绝不跟随写入
        {
            let env = HotUpdateEnv::new("hot-symlink", MockPortRegistry::new(), None, false);
            let outside = env.root.join("outside_updates");
            fs::create_dir_all(&outside).unwrap();
            write_pending_update(&outside, b"OUTSIDE_PAYLOAD", "build-sym");
            fs::remove_dir_all(&env.sup.config.updates_dir_path).unwrap();
            #[cfg(windows)]
            let linked = std::os::windows::fs::symlink_dir(&outside, &env.sup.config.updates_dir_path).is_ok()
                || Command::new("cmd.exe").args(["/d", "/c", "mklink", "/J", &clean_path_string(&env.sup.config.updates_dir_path), &clean_path_string(&outside)])
                    .stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success());
            #[cfg(unix)]
            let linked = std::os::unix::fs::symlink(&outside, &env.sup.config.updates_dir_path).is_ok();
            assert!(linked);
            let err = env.sup.check_hot_update_now().unwrap_err();
            assert!(err.contains("符号链接") || err.contains("symlink"));
            assert!(!outside.join(FAILED_MANIFEST_FILE).exists());
            #[cfg(windows)] let _ = fs::remove_dir(&env.sup.config.updates_dir_path);
            #[cfg(not(windows))] let _ = fs::remove_file(&env.sup.config.updates_dir_path);
        }

        // 1. 传统线上名与 Cargo 测试宿主默认：100% 保持 30186 / jimubotsData / jimubots-server 不变
        // 2. jimubotsS8：自动切换 jimubotsS8-server / jimubotsDataS8 / 30086,30085,30089 / 独立互斥锁
        // 3. jimubots28：自动切换 jimubots28-server / jimubotsDataS8 / 30086,30085,30089 / 独立互斥锁
        // 4. 单实例互斥锁在相同或不同数据目录均完全隔离
        // 5. config.yaml 自定义端口与 --data 命令行覆盖优先于默认 S8 值；热更新 manifest 严格校验后缀；开发态优先识别 src/Serve.js 且不硬插 serve
        for stem in ["jimubots", "JimuBots", "", "jimubots_shell_lib-0123456789abcdef", "jimubots-0123456789abcdef"] {
            let p = resolve_shell_profile(stem);
            assert!(!p.is_isolated && p.default_server_port == 30186 && p.default_control_port == 30185 && p.default_data_dir == "jimubotsData" && p.app_display_name == "玄圭AI");
        }
        for (stem, tag, bin, disp, mux) in [
            ("jimubotsS8", "S8", "jimubotsS8-server", "玄圭AI S8", "Local\\JimuBotsShell_jimubotsS8"),
            ("jimubots28", "28", "jimubots28-server", "玄圭AI 28", "Local\\JimuBotsShell_jimubots28"),
        ] {
            let p = resolve_shell_profile(stem);
            assert!(p.is_isolated && p.instance_tag.as_deref() == Some(tag) && p.backend_exe_stem == bin && p.default_data_dir == "jimubotsDataS8" && p.default_server_port == 30086 && p.default_control_port == 30085 && p.default_trial_port == 30089 && p.app_display_name == disp && p.mutex_prefix == mux);
            assert_eq!(format_window_title_for_profile(&p, "0.8.047"), format!("{disp} V0.8.047"));
        }
        let (legacy, s8, p28) = (resolve_shell_profile("jimubots"), resolve_shell_profile("jimubotsS8"), resolve_shell_profile("jimubots28"));
        let shared = Path::new("portable/jimubotsDataS8");
        let (m_leg, m_s8, m_28) = (build_single_instance_mutex_name(&legacy, shared), build_single_instance_mutex_name(&s8, shared), build_single_instance_mutex_name(&p28, shared));
        assert!(m_leg != m_s8 && m_leg != m_28 && m_s8 != m_28);

        let root = temp_test_dir("profile-bootstrap-s8");
        let (exe_dir, rt_dir, iso_cwd) = (root.join("stage"), root.join("stage/runtime"), root.join("l1/l2/l3/l4/l5/l6/l7/l8"));
        for d in [&rt_dir, &iso_cwd] { fs::create_dir_all(d).unwrap(); }
        let s8_bin = rt_dir.join(s8.backend_binary_name());
        fs::write(&s8_bin, b"s8-server-stub").unwrap();
        let cfg = resolve_shell_config_for_profile(&CliArgs::default(), &s8, &exe_dir, &iso_cwd, false).unwrap();
        assert_eq!((cfg.data_dir_path, cfg.port, cfg.control_port, cfg.trial_port, cfg.backend_target), (exe_dir.join("jimubotsDataS8"), 30086, 30085, 30089, BackendTarget::Binary(s8_bin.clone())));

        let custom_data = root.join("custom-s8-data");
        fs::create_dir_all(&custom_data).unwrap();
        fs::write(custom_data.join("config.yaml"), "server:\n  port: 30096\nports:\n  shell: 30095\n").unwrap();
        let ccfg = resolve_shell_config_for_profile(&CliArgs { data_dir: Some(custom_data.clone()), ..CliArgs::default() }, &s8, &exe_dir, &iso_cwd, false).unwrap();
        assert_eq!((ccfg.data_dir_path, ccfg.port, ccfg.control_port), (custom_data, 30096, 30095));

        let m = PendingUpdateManifest { binary_name: s8.backend_binary_name(), sha256: compute_file_sha256(&s8_bin).unwrap(), version: "0.8.047".into(), build_id: "b-s8".into(), size_bytes: Some(14), created_at: None };
        assert!(validate_pending_manifest_for_stem(&m, &s8_bin, &s8.backend_exe_stem).is_ok());
        assert!(validate_pending_manifest_for_stem(&m, &s8_bin, "jimubots-server").is_err());

        let (dev_repo, dev_exe) = (iso_cwd.join("repo"), iso_cwd.join("repo/empty-dist"));
        for d in [dev_repo.join("src"), dev_exe.clone()] { fs::create_dir_all(d).unwrap(); }
        let serve_js = dev_repo.join("src/Serve.js");
        fs::write(&serve_js, "// serve").unwrap();
        assert!(matches!(discover_backend_target_with_profile(&dev_exe, &dev_repo, None, &s8.backend_exe_stem), BackendTarget::DevBun { ref entry_ts, .. } if entry_ts == &serve_js));
        let serve_args: Vec<String> = build_dev_bun_command("bun", &dev_repo, &serve_js, "jimubotsDataS8", 30086, true).get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(serve_args, vec![clean_path_string(&serve_js), "--data".into(), "jimubotsDataS8".into(), "--port".into(), "30086".into()]);
        let bin_args: Vec<String> = build_binary_backend_command(&s8_bin, &clean_path_string(&exe_dir), "jimubotsDataS8", 30086).get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(bin_args, ["serve", "--data", "jimubotsDataS8", "--port", "30086"]);
        let _ = fs::remove_dir_all(&root);
    }
}
