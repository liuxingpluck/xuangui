//! JimuBots 桌面壳子可执行程序入口（`main.rs`）：
//! 1. Release 构建下隐藏 Windows 黑色控制台窗口；
//! 2. 解析命令行参数（`--data`、`--port`、`--tray`、`--version`、`--help`），按运行档案输出版本或帮助信息；
//! 3. 在 Tauri 与 WebView2 初始化之前提前完成便携环境与零 C 盘缓存变量锁定，再交由 `jimubots_shell_lib::run` 启动主循环。

// Release 构建禁止弹出黑色控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::process::ExitCode;

use jimubots_shell_lib::supervisor::{
    bootstrap_portable_env, parse_cli_args, resolve_current_shell_profile, ShellProfile, SHELL_VERSION,
};

/// 按当前运行档案格式化 `--version` 单行版本说明（隔离实例附带可执行文件名标识）。
fn format_version_line(profile: &ShellProfile) -> String {
    if profile.is_isolated {
        format!("XGAI Shell V{SHELL_VERSION} ({})", profile.exe_stem)
    } else {
        format!("XGAI Shell V{SHELL_VERSION}")
    }
}

/// 按当前运行档案格式化 `--help` 命令行用法与默认端口/目录档案说明。
fn format_help_text(profile: &ShellProfile) -> String {
    let bin_name = if cfg!(windows) { format!("{}.exe", profile.exe_stem) } else { profile.exe_stem.clone() };
    format!(
        "{} — 极简零业务桌面壳子\n\n\
         用法:\n  {bin_name} [--data <目录>] [--port <端口>] [--tray] [--version] [--help]\n\n\
         默认档案:\n  数据目录: {}\n  主服务端口: {}\n  控制端口: {}\n  后端二进制: {}",
        format_version_line(profile),
        profile.default_data_dir,
        profile.default_server_port,
        profile.default_control_port,
        profile.backend_binary_name(),
    )
}

/// 进程主入口：解析命令行开关、锁定便携零 C 盘环境变量并拉起 Tauri 桌面壳子。
fn main() -> ExitCode {
    // 1. 解析命令行参数，非法参数直接返回退出码 2
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    let cli = match parse_cli_args(&raw_args) {
        Ok(parsed) => parsed,
        Err(err) => { eprintln!("[jimubots-shell] 参数错误：{err}"); return ExitCode::from(2); }
    };

    // 2. 处理 `--version` / `--help` 纯查询开关并立即正常退出
    if cli.show_version || cli.show_help {
        let profile = resolve_current_shell_profile();
        println!("{}", if cli.show_version { format_version_line(&profile) } else { format_help_text(&profile) });
        return ExitCode::SUCCESS;
    }

    // 3. 必须在 tauri::Builder 初始化 WebView2 之前锁定零 C 盘环境变量，随后启动桌面壳主循环
    let config = match bootstrap_portable_env(&cli) {
        Ok(cfg) => cfg,
        Err(err) => { eprintln!("[jimubots-shell] 初始化便携环境失败：{err}"); return ExitCode::FAILURE; }
    };
    jimubots_shell_lib::run(config);
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;
    use jimubots_shell_lib::supervisor::resolve_shell_profile;

    #[test]
    fn version_and_help_format_reflect_shell_profile() {
        let legacy = resolve_shell_profile("jimubots");
        assert_eq!(format_version_line(&legacy), format!("XGAI Shell V{SHELL_VERSION}"));
        let legacy_help = format_help_text(&legacy);
        for s in ["jimubotsData", "30186"] { assert!(legacy_help.contains(s)); }

        let s8 = resolve_shell_profile("jimubotsS8");
        assert_eq!(format_version_line(&s8), format!("XGAI Shell V{SHELL_VERSION} (jimubotsS8)"));
        let s8_help = format_help_text(&s8);
        for s in ["jimubotsS8", "jimubotsDataS8", "30086", "30085"] { assert!(s8_help.contains(s)); }
    }
}
