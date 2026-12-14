//! JimuBots 桌面壳子编译期构建脚本（`build.rs`）：
//! 1. 监听仓根 `version.json` 变更，采用零外部依赖的轻量 JSON 解析器提取顶层 `shellVersion` 字段；
//! 2. 通过 `cargo:rustc-env=JIMUBOTS_SHELL_VERSION=...` 注入编译期壳子版本号，并在 `OUT_DIR` 落盘快照供单测核对；
//! 3. 调用 `tauri_build::build()` 生成 Tauri v2 所需的 Windows 资源清单与编译上下文。

use std::{env, fs, path::Path};

//==========================================================
//  1. 版本号兜底常量与极简 JSON 解析辅助函数
//==========================================================

/// 仓根 `version.json` 缺失或 `shellVersion` 非法时的默认兜底版本号。
const DEFAULT_SHELL_VERSION: &str = "1.009";
/// 无法读取 `version.json` 时写入 `OUT_DIR/version_snapshot.json` 的兜底 JSON 文本。
const FALLBACK_VERSION_JSON: &str = "{\n  \"appVersion\": \"1.009\",\n  \"shellVersion\": \"1.009\"\n}\n";

/// 跳过字节切片中从索引 `i` 开始的连续 ASCII 空白字符，返回首个非空白字节下标。
fn skip_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && b[i].is_ascii_whitespace() { i += 1; }
    i
}

/// 从 `raw` 的 `start` 字节偏移处解析一个完整的 JSON 字符串字面量（支持转义序列与 `\uXXXX`），返回 `(解码字符串, 结束后的下一个字节偏移)`。
fn parse_str(raw: &str, start: usize) -> Option<(String, usize)> {
    // 1. 校验起始双引号并初始化扫描游标与输出缓冲
    let b = raw.as_bytes();
    if b.get(start) != Some(&b'"') { return None; }
    let (mut i, mut out) = (start + 1, String::new());


    // 2. 逐字节扫描字符串正文，按 RFC 8259 还原转义字符与 Unicode 码点
    while i < b.len() {
        match b[i] {
            b'"' => return Some((out, i + 1)),
            b'\\' => {
                i += 1;
                match *b.get(i)? {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = u32::from_str_radix(raw.get(i + 1..i + 5)?, 16).ok()?;
                        if let Some(ch) = char::from_u32(code) { out.push(ch); }
                        i += 4;
                    }
                    _ => { let ch = raw[i..].chars().next()?; out.push(ch); i += ch.len_utf8(); continue; }
                }
                i += 1;
            }
            _ => { let ch = raw[i..].chars().next()?; out.push(ch); i += ch.len_utf8(); }
        }
    }
    None
}

/// 跳过 `raw` 中从 `start` 开始的任意 JSON 值（字符串、嵌套对象/数组或原始标量），返回该值结束后的字节偏移。
fn skip_val(raw: &str, start: usize) -> Option<usize> {
    let b = raw.as_bytes();
    let mut i = skip_ws(b, start);
    match *b.get(i)? {
        b'"' => parse_str(raw, i).map(|(_, n)| n),
        b'{' | b'[' => {
            let mut depth = 0usize;
            while i < b.len() {
                match b[i] {
                    b'"' => i = parse_str(raw, i)?.1,
                    b'{' | b'[' => { depth += 1; i += 1; }
                    b'}' | b']' => { depth -= 1; i += 1; if depth == 0 { return Some(i); } }
                    _ => i += 1,
                }
            }
            None
        }
        _ => {
            while i < b.len() && !matches!(b[i], b',' | b'}' | b']') && !b[i].is_ascii_whitespace() { i += 1; }
            Some(i)
        }
    }
}

/// 仅从 JSON 顶层对象中提取指定字符串字段值（自动去除 UTF-8 BOM 与前导 `v`/`V`，过滤控制字符），避免误命中嵌套同名键。
fn extract_top_level_string_field(raw: &str, target_key: &str) -> Option<String> {
    // 1. 剥离可选 UTF-8 BOM 并定位顶层对象起始花括号
    let clean = raw.trim_start_matches('\u{feff}');
    let b = clean.as_bytes();
    let mut i = skip_ws(b, 0);
    if b.get(i) != Some(&b'{') { return None; }
    i += 1;


    // 2. 逐项遍历顶层键值对，命中目标键则规范化返回，其余值整体跳过
    loop {
        i = skip_ws(b, i);
        match b.get(i) {
            Some(b'}') | None => return None,
            Some(b',') => { i += 1; continue; }
            Some(b'"') => {}
            _ => return None,
        }
        let (key, after_key) = parse_str(clean, i)?;
        i = skip_ws(b, after_key);
        if b.get(i) != Some(&b':') { return None; }
        i = skip_ws(b, i + 1);
        if key == target_key && b.get(i) == Some(&b'"') {
            let (val, next) = parse_str(clean, i)?;
            let trimmed = val.trim().trim_start_matches(['v', 'V']).trim();
            if !trimmed.is_empty() && !trimmed.chars().any(char::is_control) {
                return Some(trimmed.to_string());
            }
            i = next;
        } else {
            i = skip_val(clean, i)?;
        }
        i = skip_ws(b, i);
        match b.get(i) { Some(b',') => i += 1, _ => return None }
    }
}

//==========================================================
//  2. Cargo 构建脚本入口：注入壳子版本号并触发 Tauri 构建
//==========================================================

/// 构建脚本主入口：监听版本清单、注入 `JIMUBOTS_SHELL_VERSION` 环境变量、落盘版本快照并执行 `tauri_build::build()`。
fn main() {
    // 1. 声明增量构建依赖文件，确保 version.json 或 build.rs 变更时重新触发
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../../../version.json");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    let manifest_dir = env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".into());
    let version_json_path = Path::new(&manifest_dir).join("..").join("..").join("..").join("version.json");

    // 2. 读取仓根 version.json 并提取顶层 shellVersion，失败时安全回退默认版本号
    let raw_version_json = fs::read_to_string(&version_json_path)
        .ok()
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| FALLBACK_VERSION_JSON.into());
    let shell_version = extract_top_level_string_field(&raw_version_json, "shellVersion")
        .unwrap_or_else(|| DEFAULT_SHELL_VERSION.into());

    // 3. 向编译期导出版本号与版本快照，最后交由 tauri-build 生成应用资源
    println!("cargo:rustc-env=JIMUBOTS_SHELL_VERSION={shell_version}");
    if let Ok(out_dir) = env::var("OUT_DIR") {
        let _ = fs::write(Path::new(&out_dir).join("version_snapshot.json"), raw_version_json);
    }
    tauri_build::build();
}
