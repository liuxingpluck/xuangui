//! 原生窗口目标分类器与导航隔离辅助模块：
//! 将所有前端/WebView 跳转统一划分为同源站内（`jb-*`）、本机第三方回环（`prog-*`）、受控外链（`ext-*`）或拒绝（`Blocked`），
//! 彻底取代系统默认浏览器跳转并阻断不安全协议与 SSRF/运维端口自环访问。

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};

/// 单个壳子实例同时允许打开的受控外链窗口上限（防止 `window.open` 风暴耗尽资源）。
pub const MAX_EXT_WINDOWS: usize = 8;
const MAX_NATIVE_URL_CHARS: usize = 4096;

/// 原生窗口分类标识（供前端与控制 API 返回结构化类型）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeWindowKind { SameOrigin, Loopback, External }

impl NativeWindowKind {
    /// 返回给前端与 HTTP JSON 的稳定字符串标识。
    pub fn as_str(self) -> &'static str {
        match self { Self::SameOrigin => "same_origin", Self::Loopback => "program", Self::External => "external" }
    }
}

/// 统一目标 URL 分类结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NativeTarget { SameOrigin { url: String }, Loopback { url: String }, External { url: String }, Blocked { reason: String } }

fn blocked(reason: impl Into<String>) -> NativeTarget { NativeTarget::Blocked { reason: reason.into() } }

/// 判断端口是否命中 JimuBots 专属运维保护段（`30085~30089` / `30185~30189`）。
pub fn is_blocked_ops_port(port: u16) -> bool { (30085..=30089).contains(&port) || (30185..=30189).contains(&port) }

/// 归一化主机名字面量：去首尾空白、转小写并剥离 IPv6 方括号。
fn normalize_host_literal(raw_host: &str) -> String {
    let t = raw_host.trim().to_ascii_lowercase();
    t.strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(&t).to_string()
}

/// 判断 IPv4 地址是否属于回环、私网、链路本地、CGNAT、文档测试或保留网段。
fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified() || ip.is_broadcast() || ip.is_multicast()
        || (o[0] == 100 && (64..=127).contains(&o[1]))
        || (o[0] == 192 && o[1] == 0 && matches!(o[2], 0 | 2))
        || (o[0] == 198 && (matches!(o[1], 18 | 19) || (o[1] == 51 && o[2] == 100)))
        || (o[0] == 203 && o[1] == 0 && o[2] == 113)
        || o[0] >= 240
}

/// 判断 IPv6 地址是否属于回环、未指定、多播、唯一本地（`fc00::/7`）、链路本地（`fe80::/10`）或映射受限 IPv4。
fn is_blocked_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() { return true; }
    if let Some(v4) = ip.to_ipv4_mapped() { return is_blocked_ipv4(v4); }
    let s0 = ip.segments()[0];
    (s0 & 0xfe00) == 0xfc00 || (s0 & 0xffc0) == 0xfe80
}

/// 判断主机名或 IP 字面量是否为本机回环地址。
pub fn is_loopback_host(raw_host: &str) -> bool {
    let clean = normalize_host_literal(raw_host);
    clean == "localhost" || clean.ends_with(".localhost") || match clean.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => v4.is_loopback(),
        Ok(IpAddr::V6(v6)) => v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|m| m.is_loopback()),
        Err(_) => false,
    }
}

/// 判断非回环目标主机是否命中私网、链路本地、元数据或内网保留域名。
pub fn is_blocked_non_public_host(raw_host: &str) -> bool {
    let clean = normalize_host_literal(raw_host);
    if clean.is_empty() || clean == "localhost" || [".localhost", ".local", ".internal", ".lan", ".home.arpa"].iter().any(|s| clean.ends_with(s)) {
        return true;
    }
    match clean.parse::<IpAddr>() { Ok(IpAddr::V4(v4)) => is_blocked_ipv4(v4), Ok(IpAddr::V6(v6)) => is_blocked_ipv6(v6), Err(_) => false }
}

/// 统一分类待打开目标地址（支持传入当前运行档案的控制端口与试跑端口，所有原生窗口入口的唯一真相源）。
pub fn classify_native_target_with_ports(raw_url: &str, server_port: u16, control_port: u16, trial_port: u16) -> NativeTarget {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() { return blocked("目标地址不能为空"); }
    if trimmed.chars().count() > MAX_NATIVE_URL_CHARS { return blocked("目标地址长度超出安全上限"); }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) { return blocked("目标地址包含非法空白或控制字符"); }
    let Ok(parsed) = tauri::Url::parse(trimmed) else { return blocked("无效的 URL 格式"); };
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" { return blocked(format!("已拦截不安全协议：{scheme}:")); }
    if !parsed.username().is_empty() || parsed.password().is_some() { return blocked("禁止在地址中内嵌账号或密码"); }
    let Some(host) = parsed.host_str() else { return blocked("URL 缺少有效主机名"); };

    if is_loopback_host(host) {
        let port = parsed.port_or_known_default().unwrap_or(80);
        if scheme == "http" && port == server_port { return NativeTarget::SameOrigin { url: parsed.to_string() }; }
        if is_blocked_ops_port(port) || port == control_port || port == trial_port { return blocked(format!("已拦截本机运维保护端口：{port}")); }
        return NativeTarget::Loopback { url: parsed.to_string() };
    }
    if is_blocked_non_public_host(host) { return blocked(format!("外链窗口禁止访问内网或受限主机：{host}")); }
    NativeTarget::External { url: parsed.to_string() }
}

/// 统一分类待打开目标地址（默认使用线上控制与试跑端口）。
pub fn classify_native_target(raw_url: &str, server_port: u16) -> NativeTarget {
    classify_native_target_with_ports(raw_url, server_port, crate::supervisor::DEFAULT_SHELL_CONTROL_PORT, crate::supervisor::DEFAULT_TRIAL_PORT)
}

/// 判断主窗口与 `jb-*` 同源站内窗口是否允许直接导航到目标 URL。
pub fn is_main_navigation_allowed(url: &tauri::Url, server_port: u16) -> bool {
    let Some(host) = url.host_str() else { return false };
    let (scheme, h) = (url.scheme(), normalize_host_literal(host));
    (scheme == "tauri" && h == "localhost")
        || (matches!(scheme, "http" | "https") && h == "tauri.localhost")
        || (scheme == "http" && matches!(h.as_str(), "127.0.0.1" | "localhost" | "::1") && url.port_or_known_default() == Some(server_port))
}

/// 判断两个 URL 是否保持完全相同的 `(scheme, normalized_host, port)`（供 `prog-*` 窗口锁域）。
pub fn is_same_origin_url(base: &tauri::Url, cand: &tauri::Url) -> bool {
    matches!((base.host_str(), cand.host_str()), (Some(bh), Some(ch))
        if base.scheme() == cand.scheme() && normalize_host_literal(bh) == normalize_host_literal(ch) && base.port_or_known_default() == cand.port_or_known_default())
}

/// 计算 32 位 FNV-1a 哈希指纹（用于生成确定性窗口标签与单实例互斥锁后缀）。
pub(crate) fn fnv1a_32(input: &str) -> u32 {
    input.bytes().fold(0x811c_9dc5u32, |h, b| (h ^ u32::from(b)).wrapping_mul(0x0100_0193))
}

/// 将任意名称清洗为仅含小写 ASCII 字母、数字与单连字符的安全窗口标签别名。
pub(crate) fn sanitize_label_slug(raw: &str, max_len: usize) -> String {
    let (mut slug, mut last_dash) = (String::new(), false);
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() { slug.push(ch.to_ascii_lowercase()); last_dash = false; }
        else if !slug.is_empty() && !last_dash { slug.push('-'); last_dash = true; }
        if slug.len() >= max_len { break; }
    }
    slug.trim_matches('-').to_string()
}

/// 组装带前缀、安全别名与 8 位十六进制指纹的原生窗口唯一标签。
pub(crate) fn format_prefixed_label(prefix: &str, slug_src: &str, hash: u32, max_len: usize) -> String {
    let slug = sanitize_label_slug(slug_src, max_len);
    if slug.is_empty() { format!("{prefix}-{hash:08x}") } else { format!("{prefix}-{slug}-{hash:08x}") }
}

/// 为 JimuBots 同源站内页生成确定性窗口标签（前缀 `jb-`）。
pub fn build_jb_window_label(normalized_url: &str, title_hint: Option<&str>) -> String {
    let fallback = tauri::Url::parse(normalized_url).ok().map(|u| u.path().to_string()).unwrap_or_default();
    let src = title_hint.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(fallback.as_str());
    format_prefixed_label("jb", src, fnv1a_32(normalized_url), 20)
}

/// 为第三方回环服务页生成确定性窗口标签（前缀 `prog-`）。
pub fn build_loopback_window_label(normalized_url: &str, name_hint: Option<&str>) -> String {
    if let Some(clean_name) = name_hint.map(str::trim).filter(|s| !s.is_empty()) {
        return crate::supervisor::build_program_window_label(clean_name);
    }
    let hp = tauri::Url::parse(normalized_url).ok()
        .map_or_else(|| "local".into(), |u| format!("{}-{}", u.host_str().unwrap_or("local"), u.port_or_known_default().unwrap_or(80)));
    format_prefixed_label("prog", &hp, fnv1a_32(normalized_url), 20)
}

/// 为受控外部网站生成确定性窗口标签（前缀 `ext-`）。
pub fn build_ext_window_label(normalized_url: &str) -> String { format!("ext-{:08x}", fnv1a_32(normalized_url)) }

/// 按给定品牌显示名称推导原生窗口标题：外链窗口强制附带真实域名以防钓鱼伪装。
pub fn derive_window_title_with_brand(kind: NativeWindowKind, parsed_url: &tauri::Url, title_hint: Option<&str>, brand_name: &str) -> String {
    let host = parsed_url.host_str().unwrap_or("unknown");
    let clean_hint = title_hint.map(str::trim).filter(|s| !s.is_empty());
    let brand = Some(brand_name.trim()).filter(|s| !s.is_empty()).unwrap_or("玄圭AI");
    match kind {
        NativeWindowKind::External => match clean_hint {
            Some(h) if !h.eq_ignore_ascii_case(host) => format!("外链 · {host} · {}", h.chars().take(40).collect::<String>()),
            _ => format!("外链 · {host}"),
        },
        NativeWindowKind::Loopback => clean_hint.map(str::to_string).unwrap_or_else(|| format!("本地服务 · {host}:{}", parsed_url.port_or_known_default().unwrap_or(80))),
        NativeWindowKind::SameOrigin => clean_hint.unwrap_or(brand).to_string(),
    }
}

/// 计算受控外链与第三方回环页使用的独立零 C 盘 WebView2 数据目录（`<dataDir>/cache/webview2-ext`）。
pub fn resolve_ext_webview2_dir(main_webview2_dir: &Path) -> PathBuf {
    main_webview2_dir.parent().unwrap_or(main_webview2_dir).join("webview2-ext")
}

/// 校验允许通过 Tauri IPC 调用窗口控制与原生开窗命令的窗口标签（仅限 `main` 与 `jb-*`）。
pub fn is_trusted_ipc_label(label: &str) -> bool { label == "main" || label.starts_with("jb-") }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_native_target_covers_all_security_branches() {
        for url in ["http://127.0.0.1:30186/ctlist/?item=1", "http://localhost:30186/arch/"] {
            assert_eq!(classify_native_target(url, 30186), NativeTarget::SameOrigin { url: url.into() });
        }
        for url in ["http://127.0.0.1:30098/", "http://127.0.0.1:7400/static/"] {
            assert_eq!(classify_native_target(url, 30186), NativeTarget::Loopback { url: url.into() });
        }
        for port in [30185u16, 30187, 30188, 30189, 30085, 30089] {
            assert!(matches!(classify_native_target(&format!("http://127.0.0.1:{port}/"), 30186), NativeTarget::Blocked { .. }));
        }
        for bad in [
            "", "   ", "javascript:alert(1)", "file:///C:/Windows/win.ini", "data:text/html,<h1>x</h1>", "vbscript:msgbox(1)",
            "cmd://calc", "ms-settings:windowsupdate", "mailto:boss@example.com", "xmpp:user@example.com", "ircs://irc.example.com/room",
            "tel:+8613800138000", "http://user:pass@example.com/", "http://169.254.169.254/latest/meta-data/", "http://[::ffff:169.254.169.254]/",
            "http://10.0.0.1/", "http://192.168.1.1/", "http://172.16.0.5/", "http://100.64.0.1/", "http://0.0.0.0:8080/",
            "http://[fe80::1]/", "http://[fc00::1]/", "http://nas.local/", "http://service.internal/", "http://router.lan/",
        ] {
            assert!(matches!(classify_native_target(bad, 30186), NativeTarget::Blocked { .. }), "{bad}");
        }
        let ext = "https://docs.rs/tauri/latest/tauri/";
        assert_eq!(classify_native_target(ext, 30186), NativeTarget::External { url: ext.into() });
    }

    #[test]
    fn main_navigation_labels_chrome_and_s8_ports() {
        for (url, port, ok) in [
            ("tauri://localhost/index.html", 30186, true), ("http://tauri.localhost/index.html", 30186, true),
            ("http://127.0.0.1:30186/#/chat", 30186, true), ("http://localhost:30186/", 30186, true),
            ("http://127.0.0.1:30098/", 30186, false), ("https://example.com/", 30186, false), ("http://127.0.0.1:30189/", 30189, true),
        ] {
            assert_eq!(is_main_navigation_allowed(&tauri::Url::parse(url).unwrap(), port), ok, "{url}");
        }
        let (jb, prog, ext) = (
            build_jb_window_label("http://127.0.0.1:30186/ctlist/", Some("ctlist")),
            build_loopback_window_label("http://127.0.0.1:30098/", Some("aobb-console")),
            build_ext_window_label("https://example.com/"),
        );
        assert!(jb.starts_with("jb-") && prog.starts_with("prog-") && ext.starts_with("ext-"));
        assert!(is_trusted_ipc_label("main") && is_trusted_ipc_label(&jb) && !is_trusted_ipc_label(&prog) && !is_trusted_ipc_label(&ext));
        assert_eq!(resolve_ext_webview2_dir(Path::new("./jimubotsData/cache/webview2")), PathBuf::from("./jimubotsData/cache/webview2-ext"));
        assert_eq!(classify_native_target_with_ports("http://127.0.0.1:30086/ctlist/", 30086, 30085, 30089), NativeTarget::SameOrigin { url: "http://127.0.0.1:30086/ctlist/".into() });
        for p in [30085u16, 30089, 30185, 30186, 30189] {
            assert!(matches!(classify_native_target_with_ports(&format!("http://127.0.0.1:{p}/"), 30086, 30085, 30089), NativeTarget::Blocked { .. }));
        }
        let parsed = tauri::Url::parse("http://127.0.0.1:30086/").unwrap();
        assert_eq!(derive_window_title_with_brand(NativeWindowKind::SameOrigin, &parsed, None, "玄圭AI S8"), "玄圭AI S8");
    }
}
