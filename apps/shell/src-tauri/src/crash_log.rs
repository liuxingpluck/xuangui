//! JimuBots 桌面壳子崩溃日志持久化模块（`#394` / `#395`）：
//! 1. 通过 `std::panic::set_hook` 串联既有 panic hook，不吞掉原有诊断输出；
//! 2. 将 UTC 时间戳、线程名、panic payload、源码位置（`file:line`）及强制回溯栈追加至 `<log_dir>/shell-crash.log`；
//! 3. hook 内部严禁二次 panic（全路径 Result 容错，绝不使用 `.unwrap()` / `.expect()`）。

use std::any::Any;
use std::backtrace::Backtrace;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::panic::{self, Location};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// 壳子崩溃日志文件名（固定落盘于 `<dataDir>/logs/shell-crash.log`）。
pub const SHELL_CRASH_LOG_FILE: &str = "shell-crash.log";

/// 将 Unix 秒数转换为 ISO-8601 UTC 字符串（纯标准库 Howard Hinnant 历法算法，零外部依赖、永不 panic）。
fn format_utc_timestamp(now: SystemTime) -> String {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let (secs, ms) = (dur.as_secs(), dur.subsec_millis());
    let (days, sod) = ((secs / 86_400) as i64, secs % 86_400);
    let (h, m, s) = (sod / 3_600, (sod % 3_600) / 60, sod % 60);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = (yoe as i64) + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{ms:03}Z")
}

/// 从 panic payload 中安全提取可读文本。
fn extract_panic_payload(payload: &(dyn Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| (*s).to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "<non-string panic payload>".to_string())
}

/// 将单次 panic 快照格式化并最佳努力追加至 `<log_dir>/shell-crash.log`（绝不 panic）。
fn append_panic_entry(log_dir: &Path, payload_any: &(dyn Any + Send), loc: Option<&Location<'_>>) {
    let timestamp = format_utc_timestamp(SystemTime::now());
    let thread_name = std::thread::current().name().unwrap_or("<unnamed>").to_string();
    let payload = extract_panic_payload(payload_any);
    let location = loc.map_or_else(|| "<unknown>".into(), |l| format!("{}:{}", l.file(), l.line()));
    let backtrace = Backtrace::force_capture();
    let entry = format!(
        "=== JIMUBOTS SHELL PANIC [{timestamp}] ===\nthread: {thread_name}\nlocation: {location}\npayload: {payload}\nbacktrace:\n{backtrace}\n\n"
    );
    if fs::create_dir_all(log_dir).is_ok() {
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_dir.join(SHELL_CRASH_LOG_FILE)) {
            let _ = file.write_all(entry.as_bytes());
            let _ = file.flush();
        }
    }
}

/// 安装桌面壳子全局 panic hook：串联前序 hook 并持久化崩溃回溯至 `<log_dir>/shell-crash.log`。
pub fn install_panic_hook(log_dir: PathBuf) {
    let prev_hook = panic::take_hook();
    panic::set_hook(Box::new(move |info| {
        append_panic_entry(&log_dir, info.payload(), info.location());
        prev_hook(info);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_unix_epoch_and_known_utc_timestamp() {
        assert_eq!(format_utc_timestamp(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        let sample = UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        assert_eq!(format_utc_timestamp(sample), "2023-11-14T22:13:20.000Z");
    }
}
