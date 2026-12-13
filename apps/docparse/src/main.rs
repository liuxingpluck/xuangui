//! 玄圭 AI（xgai）纯 Rust 极速离线文档解析 CLI（`xgai-docparse`）：
//! 1. 仅只读解析普通文件，严禁执行文档宏、外部命令或网络请求；
//! 2. 原生支持 `.pdf` / `.docx` / `.pptx` / `.xlsx` / `.xls` / `.ods` / `.epub` / `.html` / `.htm` / `.rtf` 与纯文本；
//! 3. 对疑似扫描图片型 PDF 输出 `scannedPdf: true`，供上层自动回退至 MinerU 深度 OCR。

use calamine::{open_workbook_auto, Reader};
use quick_xml::events::Event;
use quick_xml::Reader as XmlReader;
use serde::Serialize;
use std::env;
use std::fs::{self, File};
use std::io::Read;
use std::panic;
use std::path::Path;
use zip::ZipArchive;

/// 单个输入文件最大体积预算（20 MiB）。
const MAX_RAW_BYTES: u64 = 20 * 1024 * 1024;
/// ZIP 解压累计输出字节预算上限（16 MiB，防 Zip Bomb）。
const MAX_UNZIP_BYTES: usize = 16 * 1024 * 1024;
/// 默认最大返回字符数。
const DEFAULT_MAX_CHARS: usize = 12_000;

/// CLI 标准 JSON 输出结构。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ParseOutput {
    ok: bool,
    kind: String,
    text: String,
    total_chars: usize,
    truncated: bool,
    scanned_pdf: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        emit_err("missing_file_path");
        return;
    }
    let file_path = args[1].trim();
    let mut max_chars = DEFAULT_MAX_CHARS;
    let mut idx = 2usize;
    while idx < args.len() {
        if args[idx] == "--max-chars" && idx + 1 < args.len() {
            if let Ok(parsed) = args[idx + 1].parse::<usize>() {
                if parsed > 0 {
                    max_chars = parsed;
                }
            }
            idx += 2;
        } else {
            idx += 1;
        }
    }

    let path = Path::new(file_path);
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(_) => {
            emit_err("file_not_found");
            return;
        }
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() == 0 || meta.len() > MAX_RAW_BYTES {
        emit_err("invalid_or_oversized_file");
        return;
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let (kind, raw_text, scanned_pdf) = match ext.as_str() {
        "pdf" => extract_pdf(path, meta.len()),
        "docx" => ("docx".to_string(), extract_docx(path).unwrap_or_default(), false),
        "pptx" => ("pptx".to_string(), extract_pptx(path).unwrap_or_default(), false),
        "xlsx" | "xls" | "ods" => (ext.clone(), extract_spreadsheet(path).unwrap_or_default(), false),
        "epub" => ("epub".to_string(), extract_epub(path).unwrap_or_default(), false),
        "html" | "htm" => ("html".to_string(), extract_html_file(path).unwrap_or_default(), false),
        "rtf" => ("rtf".to_string(), extract_rtf_file(path).unwrap_or_default(), false),
        _ => ("text".to_string(), extract_plain_text(path).unwrap_or_default(), false),
    };

    let normalized = normalize_text(&raw_text);
    let total_chars = normalized.chars().count();
    let (final_text, truncated) = if total_chars > max_chars {
        let sliced: String = normalized.chars().take(max_chars).collect();
        (sliced, true)
    } else {
        (normalized, false)
    };

    let out = ParseOutput {
        ok: true,
        kind,
        text: final_text,
        total_chars,
        truncated,
        scanned_pdf,
        error: None,
    };
    if let Ok(json) = serde_json::to_string(&out) {
        println!("\n{json}");
    }
}

/// 输出错误 JSON 并保持进程零崩溃退出。
fn emit_err(code: &str) {
    let out = ParseOutput {
        ok: false,
        kind: "unknown".to_string(),
        text: String::new(),
        total_chars: 0,
        truncated: false,
        scanned_pdf: false,
        error: Some(code.to_string()),
    };
    if let Ok(json) = serde_json::to_string(&out) {
        println!("\n{json}");
    }
}

/// 规整提取出的文本空白、空行与控制字符。
fn normalize_text(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch == '\r' {
            continue;
        }
        if ch == '\n' || ch == '\t' || !ch.is_control() {
            cleaned.push(ch);
        }
    }
    let mut lines: Vec<&str> = Vec::new();
    let mut empty_run = 0usize;
    for line in cleaned.lines() {
        let trimmed = line.trim_end();
        if trimmed.is_empty() {
            empty_run += 1;
            if empty_run <= 1 && !lines.is_empty() {
                lines.push("");
            }
        } else {
            empty_run = 0;
            lines.push(trimmed);
        }
    }
    lines.join("\n").trim().to_string()
}

/// 提取 PDF 正文（带 `catch_unwind` 保护；大文件但正文极短时标记 `scannedPdf: true`）。
fn extract_pdf(path: &Path, file_size: u64) -> (String, String, bool) {
    let p = path.to_path_buf();
    let extracted = panic::catch_unwind(move || pdf_extract::extract_text(&p))
        .ok()
        .and_then(|res| res.ok())
        .unwrap_or_default();
    let norm = normalize_text(&extracted);
    let scanned = norm.chars().count() < 24 && file_size > 8_192;
    ("pdf".to_string(), norm, scanned)
}

/// 在解压预算内读取单个 ZIP 条目 UTF-8 文本。
fn read_zip_entry_capped(
    archive: &mut ZipArchive<File>,
    name: &str,
    used_bytes: &mut usize,
) -> Option<String> {
    if *used_bytes >= MAX_UNZIP_BYTES {
        return None;
    }
    let file = archive.by_name(name).ok()?;
    let remain = (MAX_UNZIP_BYTES - *used_bytes) as u64;
    let mut buf = Vec::new();
    file.take(remain).read_to_end(&mut buf).ok()?;
    *used_bytes += buf.len();
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// 提取名称末尾数字序号，供幻灯片/章节自然升序排列。
fn trailing_number(name: &str) -> u32 {
    let stem = name.rsplit('/').next().unwrap_or(name);
    let digits: String = stem.chars().filter(|c| c.is_ascii_digit()).collect();
    digits.parse::<u32>().unwrap_or(0)
}

/// 解析 `.docx`（页眉、主文档与页脚）纯文本。
fn extract_docx(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut archive = ZipArchive::new(file).ok()?;
    let mut headers: Vec<String> = Vec::new();
    let mut footers: Vec<String> = Vec::new();
    let mut has_main = false;
    for i in 0..archive.len().min(256) {
        let entry = archive.by_index(i).ok()?;
        let name = entry.name().to_string();
        if name == "word/document.xml" {
            has_main = true;
        } else if name.starts_with("word/header") && name.ends_with(".xml") {
            headers.push(name);
        } else if name.starts_with("word/footer") && name.ends_with(".xml") {
            footers.push(name);
        }
    }
    headers.sort();
    footers.sort();
    let mut ordered = headers;
    if has_main {
        ordered.push("word/document.xml".to_string());
    }
    ordered.extend(footers);

    let mut used_bytes = 0usize;
    let mut parts: Vec<String> = Vec::new();
    for key in ordered {
        if let Some(xml) = read_zip_entry_capped(&mut archive, &key, &mut used_bytes) {
            let text = parse_word_xml(&xml);
            let norm = normalize_text(&text);
            if !norm.is_empty() {
                parts.push(norm);
            }
        }
    }
    Some(parts.join("\n\n"))
}

/// 流式解析 WordprocessingML XML 段落、表格与文本节点。
fn parse_word_xml(xml: &str) -> String {
    let mut reader = XmlReader::from_str(xml);
    let mut out = String::new();
    loop {
        match reader.read_event() {
            Ok(Event::Text(t)) => {
                if let Ok(unescaped) = t.unescape() {
                    out.push_str(&unescaped);
                }
            }
            Ok(Event::Empty(e)) => {
                let name = e.name();
                let local = name.as_ref();
                if local.ends_with(b":br") || local.ends_with(b":cr") {
                    out.push('\n');
                } else if local.ends_with(b":tab") {
                    out.push('\t');
                }
            }
            Ok(Event::End(e)) => {
                let name = e.name();
                let local = name.as_ref();
                if local.ends_with(b":p") || local.ends_with(b":tr") {
                    out.push('\n');
                } else if local.ends_with(b":tc") {
                    out.push('\t');
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    out
}

/// 解析 `.pptx` 全部幻灯片与备注纯文本。
fn extract_pptx(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut archive = ZipArchive::new(file).ok()?;
    let mut slides: Vec<String> = Vec::new();
    for i in 0..archive.len().min(512) {
        let entry = archive.by_index(i).ok()?;
        let name = entry.name().to_string();
        if name.starts_with("ppt/slides/slide") && name.ends_with(".xml") {
            slides.push(name);
        }
    }
    slides.sort_by_key(|s| trailing_number(s));

    let mut used_bytes = 0usize;
    let mut parts: Vec<String> = Vec::new();
    for (idx, slide_name) in slides.iter().enumerate() {
        if let Some(xml) = read_zip_entry_capped(&mut archive, slide_name, &mut used_bytes) {
            let text = parse_pptx_slide_xml(&xml);
            let norm = normalize_text(&text);
            if !norm.is_empty() {
                parts.push(format!("[幻灯片 {}]\n{}", idx + 1, norm));
            }
        }
    }
    Some(parts.join("\n\n"))
}

/// 流式解析 PPTX 单页幻灯片 XML 段落文本。
fn parse_pptx_slide_xml(xml: &str) -> String {
    let mut reader = XmlReader::from_str(xml);
    let mut out = String::new();
    let mut in_text = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                if e.name().as_ref().ends_with(b":t") {
                    in_text = true;
                }
            }
            Ok(Event::Text(t)) if in_text => {
                if let Ok(unescaped) = t.unescape() {
                    out.push_str(&unescaped);
                }
            }
            Ok(Event::End(e)) => {
                let raw = e.name();
                let local = raw.as_ref();
                if local.ends_with(b":t") {
                    in_text = false;
                } else if local.ends_with(b":p") || local.ends_with(b":tr") {
                    out.push('\n');
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    out
}

/// 解析 `.xlsx` / `.xls` / `.ods` 电子表格全部工作表正文。
fn extract_spreadsheet(path: &Path) -> Option<String> {
    let mut workbook = open_workbook_auto(path).ok()?;
    let names: Vec<String> = workbook.sheet_names().to_vec();
    let mut parts: Vec<String> = Vec::new();
    for (idx, sheet_name) in names.iter().enumerate() {
        let Ok(range) = workbook.worksheet_range(sheet_name) else {
            continue;
        };
        let mut rows: Vec<String> = Vec::new();
        for row in range.rows() {
            let cells: Vec<String> = row
                .iter()
                .map(|c| c.to_string().trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if !cells.is_empty() {
                rows.push(cells.join("\t"));
            }
        }
        if !rows.is_empty() {
            parts.push(format!("[工作表 {}：{}]\n{}", idx + 1, sheet_name, rows.join("\n")));
        }
    }
    Some(parts.join("\n\n"))
}

/// 解析 `.epub` 电子书 XHTML 章节正文。
fn extract_epub(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut archive = ZipArchive::new(file).ok()?;
    let mut chapters: Vec<String> = Vec::new();
    for i in 0..archive.len().min(512) {
        let entry = archive.by_index(i).ok()?;
        let name = entry.name().to_string();
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".xhtml") || lower.ends_with(".html") || lower.ends_with(".htm") {
            chapters.push(name);
        }
    }
    chapters.sort();
    let mut used_bytes = 0usize;
    let mut parts: Vec<String> = Vec::new();
    for ch in chapters {
        if let Some(html) = read_zip_entry_capped(&mut archive, &ch, &mut used_bytes) {
            let text = strip_html_to_text(&html);
            let norm = normalize_text(&text);
            if !norm.is_empty() {
                parts.push(norm);
            }
        }
    }
    Some(parts.join("\n\n"))
}

/// 提取 HTML/HTM 本地文件纯文本。
fn extract_html_file(path: &Path) -> Option<String> {
    let raw = fs::read(path).ok()?;
    let html = String::from_utf8_lossy(&raw);
    Some(strip_html_to_text(&html))
}

/// 将 HTML/XHTML 流式剥离标签（跳过 `<script>` / `<style>`）并保留块级换行。
fn strip_html_to_text(html: &str) -> String {
    let mut reader = XmlReader::from_str(html);
    reader.config_mut().check_end_names = false;
    let mut out = String::new();
    let mut skip_depth = 0usize;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let tag = String::from_utf8_lossy(e.name().as_ref()).to_ascii_lowercase();
                if tag == "script" || tag == "style" || tag == "noscript" {
                    skip_depth += 1;
                }
            }
            Ok(Event::End(e)) => {
                let tag = String::from_utf8_lossy(e.name().as_ref()).to_ascii_lowercase();
                if tag == "script" || tag == "style" || tag == "noscript" {
                    skip_depth = skip_depth.saturating_sub(1);
                } else if skip_depth == 0
                    && matches!(
                        tag.as_str(),
                        "p" | "div" | "li" | "tr" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "section" | "article"
                    )
                {
                    out.push('\n');
                }
            }
            Ok(Event::Empty(e)) => {
                let tag = String::from_utf8_lossy(e.name().as_ref()).to_ascii_lowercase();
                if skip_depth == 0 && tag == "br" {
                    out.push('\n');
                }
            }
            Ok(Event::Text(t)) if skip_depth == 0 => {
                let raw = t.unescape().map(|c| c.into_owned()).unwrap_or_else(|_| {
                    String::from_utf8_lossy(t.as_ref()).into_owned()
                });
                out.push_str(&raw);
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }
    out
}

/// 轻量剥离 `.rtf` 控制字与花括号，提取可读正文。
fn extract_rtf_file(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let mut out = String::with_capacity(raw.len());
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0usize;
    let mut skip_group = false;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '{' || ch == '}' {
            skip_group = false;
            i += 1;
            continue;
        }
        if ch == '\\' {
            i += 1;
            if i >= chars.len() {
                break;
            }
            let next = chars[i];
            if next == '\'' && i + 2 < chars.len() {
                let hex: String = chars[i + 1..i + 3].iter().collect();
                if let Ok(byte) = u8::from_str_radix(&hex, 16) {
                    out.push(byte as char);
                }
                i += 3;
                continue;
            }
            if !next.is_ascii_alphabetic() {
                if next == '~' {
                    out.push(' ');
                } else if next == '\\' || next == '{' || next == '}' {
                    out.push(next);
                }
                i += 1;
                continue;
            }
            let start = i;
            while i < chars.len() && chars[i].is_ascii_alphabetic() {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            let num_start = i;
            if i < chars.len() && chars[i] == '-' {
                i += 1;
            }
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
            }
            let num_str: String = chars[num_start..i].iter().collect();
            if i < chars.len() && chars[i] == ' ' {
                i += 1;
            }
            if word == "par" || word == "line" {
                out.push('\n');
            } else if word == "tab" {
                out.push('\t');
            } else if word == "u" {
                if let Ok(code) = num_str.parse::<i32>() {
                    let u_val = if code < 0 { (code + 65536) as u32 } else { code as u32 };
                    if let Some(c) = char::from_u32(u_val) {
                        out.push(c);
                    }
                    if i < chars.len() && chars[i] == '?' {
                        i += 1;
                    }
                }
            } else if matches!(word.as_str(), "fonttbl" | "colortbl" | "stylesheet" | "info") {
                skip_group = true;
            }
            continue;
        }
        if !skip_group {
            out.push(ch);
        }
        i += 1;
    }
    Some(out)
}

/// 读取普通文本文件（UTF-8 优先，拒绝含 NUL 字节的二进制）。
fn extract_plain_text(path: &Path) -> Option<String> {
    let raw = fs::read(path).ok()?;
    if raw.contains(&0) {
        return None;
    }
    Some(String::from_utf8_lossy(&raw).into_owned())
}
