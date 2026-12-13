//! JimuBots 桌面壳子主窗口任务栏闪烁提醒模块（#413）：
//! 当新 AI / Relay 回复到达且主窗口处于后台或未聚焦态时，触发操作系统原生任务栏/Dock 温和闪烁提醒。

use serde::Serialize;
use tauri::{AppHandle, Manager, UserAttentionType};

/// 主窗口固定标签名。
const MAIN_WINDOW_LABEL: &str = "main";

/// `POST /shell/attention` 响应载荷。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct AttentionOutcome {
    pub ok: bool,
    pub flashed: bool,
}

/// 定位 `"main"` 主窗口：若存在且当前未获焦点，则触发系统原生任务栏温和闪烁提醒（Win32 `FlashWindowEx` / macOS Dock bounce）。
pub fn request_main_window_attention(app: &AppHandle) -> AttentionOutcome {
    let flashed = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .filter(|w| !w.is_focused().unwrap_or(false))
        .is_some_and(|w| w.request_user_attention(Some(UserAttentionType::Informational)).is_ok());
    AttentionOutcome { ok: true, flashed }
}
