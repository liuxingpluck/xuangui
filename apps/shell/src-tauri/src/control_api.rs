//! JimuBots 桌面壳子纯本机回环控制 API（严格仅绑定 `127.0.0.1:30185`，零新增外部 crate）。
//!
//! 职责边界（零业务逻辑）：
//! 1. 仅监听 `127.0.0.1:<ports.shell>`（默认 `30185`），绝不监听 `0.0.0.0`，绝不触发 Windows 防火墙弹窗；
//! 2. 对端校验强制要求 `peer_addr().ip().is_loopback()`，非回环一律拒绝 `403`；
//! 3. 提供极简控制端点：`/shell/health`、`/shell/shutdown`、`/shell/reload`、`/shell/notify`、`/shell/attention`、`/shell/open-window`、`/shell/theme`。

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::{atomic::{AtomicBool, Ordering}, Arc};
use std::thread::JoinHandle;
use std::time::Duration;

use serde::{Deserialize, Serialize};

pub use crate::supervisor::DEFAULT_SHELL_CONTROL_PORT;

const LOOPBACK_BIND_HOST: &str = "127.0.0.1";
const MAX_REQUEST_BYTES: usize = 16 * 1024;
const MAX_NOTIFY_TITLE_CHARS: usize = 120;
const MAX_NOTIFY_BODY_CHARS: usize = 500;
const MAX_NOTIFY_URL_CHARS: usize = 512;
const SHUTDOWN_DELAY: Duration = Duration::from_millis(100);

/// 托盘原子级原生桌面通知载荷（经严格长度截断与协议白名单清洗）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotifyPayload { pub title: String, pub body: String, pub url: Option<String> }

/// `POST /shell/open-window` 请求载荷（唤起 Tauri 原生窗口）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenWindowPayload {
    pub url: String,
    #[serde(default)] pub title: Option<String>,
    #[serde(default)] pub name: Option<String>,
    #[serde(default)] pub kind_hint: Option<String>,
}

/// `POST /shell/open-window` 响应载荷。
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenWindowOutcome {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")] pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub reused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")] pub reason: Option<String>,
}

/// 桌面壳原生 DWM 窗口材质枚举。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BackdropKind { None, Mica, Acrylic, Tabbed }

impl BackdropKind {
    /// 返回材质规范小写字符串。
    pub fn as_str(&self) -> &'static str {
        match self { Self::None => "none", Self::Mica => "mica", Self::Acrylic => "acrylic", Self::Tabbed => "tabbed" }
    }
    /// 严格解析材质字符串（未知值返回 `None`，拒绝猜值）。
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "none" => Some(Self::None), "mica" => Some(Self::Mica), "acrylic" => Some(Self::Acrylic), "tabbed" => Some(Self::Tabbed), _ => None,
        }
    }
}

/// `POST /shell/theme` 解析校验后的主题与材质请求载荷。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThemeRequestPayload { pub theme: String, pub backdrop: BackdropKind }

/// `POST /shell/theme` 响应载荷（包含真实生效值、是否降级或被不透明主题强制覆写）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeOutcome {
    pub ok: bool, pub theme: String, pub backdrop: BackdropKind, pub applied: String, pub degraded: bool, pub changed: bool,
    #[serde(skip_serializing_if = "Option::is_none")] pub forced: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub reason: Option<String>,
}

/// 壳子本机控制 API 的运行时回调与元信息。
pub struct ControlCallbacks {
    pub shell_version: String,
    pub server_port: Arc<dyn Fn() -> u16 + Send + Sync>,
    pub on_reload: Arc<dyn Fn() + Send + Sync>,
    pub on_shutdown: Arc<dyn Fn() + Send + Sync>,
    pub on_notify: Arc<dyn Fn(NotifyPayload) -> bool + Send + Sync>,
    pub on_attention: Arc<dyn Fn() -> bool + Send + Sync>,
    pub on_open_window: Arc<dyn Fn(OpenWindowPayload) -> OpenWindowOutcome + Send + Sync>,
    pub on_theme: Arc<dyn Fn(ThemeRequestPayload) -> ThemeOutcome + Send + Sync>,
}

/// 控制服务共享上下文（用于监听线程与单元测试）。
pub struct ControlContext { callbacks: ControlCallbacks, shutdown_triggered: AtomicBool }
impl ControlContext {
    pub fn new(callbacks: ControlCallbacks) -> Self { Self { callbacks, shutdown_triggered: AtomicBool::new(false) } }
}

/// 正在运行的本机回环控制 HTTP 服务句柄；Drop 时唤醒并停止监听线程。
pub struct ControlApiHandle { port: u16, stop_flag: Arc<AtomicBool>, thread: Option<JoinHandle<()>> }
impl ControlApiHandle {
    pub fn port(&self) -> u16 { self.port }
    /// 优雅停止控制 API 监听线程。
    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(h) = self.thread.take() {
            if std::thread::current().id() != h.thread().id() {
                let _ = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], self.port)), Duration::from_millis(200));
                let _ = h.join();
            }
        }
    }
}
impl Drop for ControlApiHandle { fn drop(&mut self) { self.stop(); } }

/// 解析后的极简 HTTP/1.1 控制请求。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlHttpRequest {
    pub method: String, pub path: String, pub host: Option<String>, pub origin: Option<String>, pub sec_fetch_site: Option<String>, pub body: String,
}

/// 控制 API 路由分派结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ControlRoute { Health, Shutdown, Reload, Notify, Attention, OpenWindow, Theme, MethodNotAllowed(&'static str), NotFound }

/// 极简 HTTP/1.1 JSON 响应。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlHttpResponse {
    pub status_code: u16, pub status_text: &'static str, pub allow_header: Option<&'static str>, pub cors_origin: Option<String>, pub body: String,
}

impl ControlHttpResponse {
    fn json(status_code: u16, status_text: &'static str, body: String) -> Self {
        Self { status_code, status_text, allow_header: None, cors_origin: None, body }
    }
    fn from_outcome<T: Serialize>(ok: bool, outcome: &T) -> Self {
        let body = serde_json::to_string(outcome).unwrap_or_else(|_| r#"{"ok":false,"reason":"serialize_failed"}"#.into());
        if ok { Self::json(200, "OK", body) } else { Self::json(400, "Bad Request", body) }
    }
    fn with_cors(mut self, origin: Option<&str>) -> Self { self.cors_origin = origin.map(str::to_string); self }
    fn error(status_code: u16, status_text: &'static str, code: &'static str) -> Self {
        let code_json = serde_json::to_string(code).unwrap_or_else(|_| format!("\"{code}\""));
        Self::json(status_code, status_text, format!(r#"{{"ok":false,"error":{code_json}}}"#))
    }
    fn method_not_allowed(allow: &'static str) -> Self {
        let mut r = Self::error(405, "Method Not Allowed", "method_not_allowed");
        r.allow_header = Some(allow);
        r
    }
    /// 序列化为完整 HTTP/1.1 响应字节流。
    pub fn to_http_bytes(&self) -> Vec<u8> {
        let mut out = format!("HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n", self.status_code, self.status_text, self.body.len());
        if let Some(a) = self.allow_header { out.push_str(&format!("Allow: {a}\r\n")); }
        if let Some(ref o) = self.cors_origin { out.push_str(&format!("Access-Control-Allow-Origin: {o}\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nVary: Origin\r\n")); }
        out.push_str("\r\n");
        out.push_str(&self.body);
        out.into_bytes()
    }
}

#[derive(Deserialize)]
struct RawNotifyRequestBody { #[serde(default)] title: Option<String>, #[serde(default)] body: Option<String>, #[serde(default)] url: Option<String> }
#[derive(Deserialize)]
struct RawThemeRequestBody { #[serde(default)] theme: Option<String>, #[serde(default)] backdrop: Option<String> }

fn sanitize_text(raw: &str, max_chars: usize, single_line: bool) -> String {
    let stripped = raw.replace('\0', "");
    (if single_line { stripped.replace(['\r', '\n'], " ") } else { stripped }).trim().chars().take(max_chars).collect()
}
fn clean_opt(opt: Option<String>, max_chars: usize) -> Option<String> { opt.map(|s| sanitize_text(&s, max_chars, true)).filter(|s| !s.is_empty()) }
fn parse_non_empty_json<T: for<'de> Deserialize<'de>>(raw_body: &str) -> Result<T, &'static str> {
    let t = raw_body.trim();
    if t.is_empty() { return Err("invalid_payload"); }
    serde_json::from_str(t).map_err(|_| "invalid_payload")
}

/// 严格校验并清洗 `POST /shell/notify` JSON 请求体（含长度截断与 `http://`/`https://` 白名单）。
pub fn parse_notify_payload(raw_body: &str) -> Result<NotifyPayload, &'static str> {
    let parsed: RawNotifyRequestBody = parse_non_empty_json(raw_body)?;
    let title = parsed.title.as_deref().map(|s| sanitize_text(s, MAX_NOTIFY_TITLE_CHARS, true)).unwrap_or_default();
    let body = parsed.body.as_deref().map(|s| sanitize_text(s, MAX_NOTIFY_BODY_CHARS, false)).unwrap_or_default();
    if title.is_empty() && body.is_empty() { return Err("invalid_payload"); }
    let url = match parsed.url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(u) => {
            let ok_proto = u.get(..7).is_some_and(|p| p.eq_ignore_ascii_case("http://")) || u.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://"));
            if u.contains(['\r', '\n', '\0']) || !ok_proto { return Err("invalid_payload"); }
            Some(u.chars().take(MAX_NOTIFY_URL_CHARS).collect())
        }
        None => None,
    };
    Ok(NotifyPayload { title, body, url })
}

/// 严格校验并清洗 `POST /shell/open-window` JSON 请求体。
pub fn parse_open_window_payload(raw_body: &str) -> Result<OpenWindowPayload, &'static str> {
    let mut parsed: OpenWindowPayload = parse_non_empty_json(raw_body)?;
    parsed.url = parsed.url.trim().to_string();
    if parsed.url.is_empty() { return Err("invalid_payload"); }
    parsed.title = clean_opt(parsed.title, MAX_NOTIFY_TITLE_CHARS);
    parsed.name = clean_opt(parsed.name, 64);
    parsed.kind_hint = clean_opt(parsed.kind_hint, 32);
    Ok(parsed)
}

/// 严格校验并清洗 `POST /shell/theme` JSON 请求体（非法 `backdrop` 返回 400）。
pub fn parse_theme_payload(raw_body: &str) -> Result<ThemeRequestPayload, &'static str> {
    let parsed: RawThemeRequestBody = parse_non_empty_json(raw_body)?;
    let backdrop = match parsed.backdrop.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => BackdropKind::parse(raw).ok_or("invalid_backdrop")?,
        None => BackdropKind::None,
    };
    Ok(ThemeRequestPayload { theme: clean_opt(parsed.theme, 64).unwrap_or_else(|| "dark".into()), backdrop })
}

/// 严格校验对端 IP 必须为本机回环地址（`127.0.0.1` / `::1`）。
pub fn is_loopback_peer(addr: &SocketAddr) -> bool { addr.ip().is_loopback() }

fn is_valid_nonzero_port(s: &str) -> bool { !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) && s.parse::<u16>().is_ok_and(|p| p > 0) }

/// 严格校验 `Host` 请求头白名单（仅放行 `127.0.0.1`、`localhost`、`[::1]` 及可选有效 `:port`），阻断 DNS rebinding。
pub fn is_allowed_loopback_host(raw_host: &str) -> bool {
    let t = raw_host.trim();
    if t.is_empty() || t.chars().any(|c| c.is_control() || c.is_whitespace() || matches!(c, '@' | '/' | '\\' | '?' | '#')) { return false; }
    let lower = t.to_ascii_lowercase();
    if let Some(after) = lower.strip_prefix("[::1]") { return after.is_empty() || after.strip_prefix(':').is_some_and(is_valid_nonzero_port); }
    match lower.split_once(':') {
        Some((h, p)) => is_valid_nonzero_port(p) && matches!(h, "127.0.0.1" | "localhost"),
        None => matches!(lower.as_str(), "127.0.0.1" | "localhost"),
    }
}

/// 判断 `Sec-Fetch-Site` 请求头是否标明来自跨站请求（`cross-site`）。
pub fn is_cross_site_fetch(raw: &str) -> bool { raw.split(',').any(|p| p.trim().eq_ignore_ascii_case("cross-site")) }

/// 校验控制 API 请求携带的 `Origin` 是否属于受信任的 JimuBots 壳子或主服务源（防止外链页 CSRF）。
pub fn is_trusted_shell_origin(raw_origin: &str, server_port: u16) -> bool {
    let norm = raw_origin.trim().trim_end_matches('/').to_ascii_lowercase();
    matches!(norm.as_str(), "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost")
        || [format!("http://127.0.0.1:{server_port}"), format!("http://localhost:{server_port}"), format!("http://[::1]:{server_port}")].contains(&norm)
}

fn normalize_request_path(target: &str) -> String {
    let no_q = target.split(['?', '#']).next().unwrap_or(target);
    let raw = if no_q.get(..7).is_some_and(|p| p.eq_ignore_ascii_case("http://")) { no_q[7..].find('/').map_or("/", |i| &no_q[7 + i..]) }
        else if no_q.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://")) { no_q[8..].find('/').map_or("/", |i| &no_q[8 + i..]) }
        else { no_q };
    if raw.is_empty() { "/".into() } else { raw.into() }
}

/// 解析 HTTP/1.1 请求头，提取规范化后的请求方法、路径、`Host`、`Origin` 与 `Sec-Fetch-Site` 头。
pub fn parse_http_request(raw_head: &[u8]) -> Result<ControlHttpRequest, &'static str> {
    let text = String::from_utf8_lossy(raw_head);
    let mut lines = text.lines();
    let first = lines.next().map(str::trim_end).filter(|l| !l.is_empty()).ok_or("empty_request")?;
    let mut parts = first.split_ascii_whitespace();
    let (method, target, version) = (parts.next().ok_or("missing_method")?, parts.next().ok_or("missing_target")?, parts.next().ok_or("missing_version")?);
    if parts.next().is_some() || !version.starts_with("HTTP/") { return Err("invalid_request_line"); }

    let (mut host, mut origin, mut sec_fetch_site) = (None, None, None::<String>);
    for (k, v) in lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim(), v.trim())).filter(|(_, v)| !v.is_empty() && !v.contains(['\r', '\n', '\0'])) {
        if k.eq_ignore_ascii_case("host") {
            if host.replace(v.to_string()).is_some() { return Err("duplicate_host"); }
        } else if k.eq_ignore_ascii_case("origin") {
            if origin.replace(v.to_string()).is_some() { return Err("duplicate_origin"); }
        } else if k.eq_ignore_ascii_case("sec-fetch-site") {
            match sec_fetch_site { Some(ref mut prev) => { prev.push(','); prev.push_str(v); } None => sec_fetch_site = Some(v.to_string()) }
        }
    }
    Ok(ControlHttpRequest { method: method.to_ascii_uppercase(), path: normalize_request_path(target), host, origin, sec_fetch_site, body: String::new() })
}

/// 根据 HTTP 方法与路径匹配壳子控制路由。
pub fn route_request(method: &str, path: &str) -> ControlRoute {
    let (is_get, is_post) = (method.trim().eq_ignore_ascii_case("GET"), method.trim().eq_ignore_ascii_case("POST"));
    match path.trim() {
        "/shell/health" => if is_get { ControlRoute::Health } else { ControlRoute::MethodNotAllowed("GET") },
        "/shell/shutdown" => if is_post { ControlRoute::Shutdown } else { ControlRoute::MethodNotAllowed("POST") },
        "/shell/reload" => if is_post { ControlRoute::Reload } else { ControlRoute::MethodNotAllowed("POST") },
        "/shell/notify" => if is_post { ControlRoute::Notify } else { ControlRoute::MethodNotAllowed("POST") },
        "/shell/attention" => if is_post { ControlRoute::Attention } else { ControlRoute::MethodNotAllowed("POST") },
        "/shell/open-window" => if is_post { ControlRoute::OpenWindow } else { ControlRoute::MethodNotAllowed("POST, OPTIONS") },
        "/shell/theme" => if is_post { ControlRoute::Theme } else { ControlRoute::MethodNotAllowed("POST, OPTIONS") },
        _ => ControlRoute::NotFound,
    }
}

/// 统一执行对端回环校验、Host 白名单校验、Sec-Fetch-Site 跨站拦截、受信任 Origin 校验、路由分派与响应生成；
/// 返回 `(响应, 是否触发延迟优雅退出)`。
pub fn dispatch_for_peer(peer_addr: &SocketAddr, req: &ControlHttpRequest, ctx: &ControlContext) -> (ControlHttpResponse, bool) {
    if !is_loopback_peer(peer_addr) { return (ControlHttpResponse::error(403, "Forbidden", "forbidden"), false); }
    if !req.host.as_deref().is_some_and(is_allowed_loopback_host) { return (ControlHttpResponse::error(403, "Forbidden", "forbidden_host"), false); }
    if req.sec_fetch_site.as_deref().is_some_and(is_cross_site_fetch) { return (ControlHttpResponse::error(403, "Forbidden", "forbidden_cross_site"), false); }
    let server_port = (ctx.callbacks.server_port)();
    if req.origin.as_deref().is_some_and(|o| !is_trusted_shell_origin(o, server_port)) {
        return (ControlHttpResponse::error(403, "Forbidden", "forbidden_origin"), false);
    }
    let cors_origin = req.origin.as_deref();
    if req.method.eq_ignore_ascii_case("OPTIONS") {
        return (ControlHttpResponse::json(204, "No Content", String::new()).with_cors(cors_origin), false);
    }
    let (resp, should_shutdown) = match route_request(&req.method, &req.path) {
        ControlRoute::Health => {
            let ver = serde_json::to_string(&ctx.callbacks.shell_version).unwrap_or_else(|_| "\"\"".into());
            (ControlHttpResponse::json(200, "OK", format!(r#"{{"ok":true,"shellVersion":{ver},"serverPort":{server_port}}}"#)), false)
        }
        ControlRoute::Shutdown => (ControlHttpResponse::json(200, "OK", r#"{"ok":true,"shuttingDown":true}"#.into()), true),
        ControlRoute::Reload => { (ctx.callbacks.on_reload)(); (ControlHttpResponse::json(200, "OK", r#"{"ok":true,"reloaded":true}"#.into()), false) }
        ControlRoute::Notify => match parse_notify_payload(&req.body) {
            Ok(p) => (ControlHttpResponse::json(200, "OK", format!(r#"{{"ok":true,"delivered":{}}}"#, (ctx.callbacks.on_notify)(p))), false),
            Err(code) => (ControlHttpResponse::error(400, "Bad Request", code), false),
        },
        ControlRoute::Attention => (ControlHttpResponse::json(200, "OK", format!(r#"{{"ok":true,"flashed":{}}}"#, (ctx.callbacks.on_attention)())), false),
        ControlRoute::OpenWindow => match parse_open_window_payload(&req.body) {
            Ok(p) => { let o = (ctx.callbacks.on_open_window)(p); (ControlHttpResponse::from_outcome(o.ok, &o), false) }
            Err(c) => (ControlHttpResponse::error(400, "Bad Request", c), false),
        },
        ControlRoute::Theme => match parse_theme_payload(&req.body) {
            Ok(p) => { let o = (ctx.callbacks.on_theme)(p); (ControlHttpResponse::from_outcome(o.ok, &o), false) }
            Err(c) => (ControlHttpResponse::error(400, "Bad Request", c), false),
        },
        ControlRoute::MethodNotAllowed(a) => (ControlHttpResponse::method_not_allowed(a), false),
        ControlRoute::NotFound => (ControlHttpResponse::error(404, "Not Found", "not_found"), false),
    };
    (resp.with_cors(cors_origin), should_shutdown)
}

enum ReadRequestOutcome { EmptyEof, BadRequest, Parsed(ControlHttpRequest) }

fn find_header_end(buf: &[u8]) -> Option<(usize, usize)> {
    match (buf.windows(4).position(|w| w == b"\r\n\r\n"), buf.windows(2).position(|w| w == b"\n\n")) {
        (Some(a), Some(b)) => Some(if a <= b { (a, 4) } else { (b, 2) }),
        (Some(a), None) => Some((a, 4)),
        (None, Some(b)) => Some((b, 2)),
        (None, None) => None,
    }
}

fn parse_content_length(header_bytes: &[u8]) -> usize {
    String::from_utf8_lossy(header_bytes).lines().skip(1).filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.trim().parse::<usize>().ok()).unwrap_or(0)
}

/// 从回环 TCP 流限时读取并解析完整 HTTP/1.1 请求头与受控大小正文。
fn read_http_request(stream: &mut TcpStream) -> ReadRequestOutcome {
    let _ = (stream.set_read_timeout(Some(Duration::from_secs(2))), stream.set_write_timeout(Some(Duration::from_secs(2))));
    let (mut buf, mut chunk) = (Vec::with_capacity(1024), [0u8; 2048]);
    let (head_end, sep_len) = loop {
        match stream.read(&mut chunk) {
            Ok(0) => return if buf.is_empty() { ReadRequestOutcome::EmptyEof } else { ReadRequestOutcome::BadRequest },
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => return if buf.is_empty() { ReadRequestOutcome::EmptyEof } else { ReadRequestOutcome::BadRequest },
        }
        if let Some(found) = find_header_end(&buf) { break found; }
        if buf.len() >= MAX_REQUEST_BYTES { return ReadRequestOutcome::BadRequest; }
    };
    let content_length = parse_content_length(&buf[..head_end]);
    if content_length > MAX_REQUEST_BYTES { return ReadRequestOutcome::BadRequest; }
    let body_start = head_end + sep_len;
    if content_length > 0 && buf.len() < body_start + content_length {
        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
        while buf.len() < body_start + content_length {
            match stream.read(&mut chunk) {
                Ok(n) if n > 0 => buf.extend_from_slice(&chunk[..n]),
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                _ => break,
            }
        }
    }
    let body_bytes = if body_start < buf.len() {
        &buf[body_start..(body_start + if content_length > 0 { content_length } else { MAX_REQUEST_BYTES }).min(buf.len())]
    } else { &[] };
    match parse_http_request(&buf[..head_end]) {
        Ok(mut req) => { req.body = String::from_utf8_lossy(body_bytes).into_owned(); ReadRequestOutcome::Parsed(req) }
        Err(_) => ReadRequestOutcome::BadRequest,
    }
}

fn write_and_close_response(stream: &mut TcpStream, resp: &ControlHttpResponse) {
    let _ = (stream.write_all(&resp.to_http_bytes()), stream.flush(), stream.shutdown(Shutdown::Write));
}

/// 处理单条入站 TCP 连接：校验回环、读取解析请求、执行分派并按需调度 100ms 延迟退出。
fn handle_connection(mut stream: TcpStream, peer_addr: SocketAddr, ctx: &ControlContext) {
    let peer = stream.peer_addr().unwrap_or(peer_addr);
    if !is_loopback_peer(&peer) { write_and_close_response(&mut stream, &ControlHttpResponse::error(403, "Forbidden", "forbidden")); return; }
    let req = match read_http_request(&mut stream) {
        ReadRequestOutcome::EmptyEof => return,
        ReadRequestOutcome::BadRequest => { write_and_close_response(&mut stream, &ControlHttpResponse::error(400, "Bad Request", "bad_request")); return; }
        ReadRequestOutcome::Parsed(req) => req,
    };
    let (resp, schedule_shutdown) = dispatch_for_peer(&peer, &req, ctx);
    write_and_close_response(&mut stream, &resp);
    drop(stream);
    if schedule_shutdown && !ctx.shutdown_triggered.swap(true, Ordering::SeqCst) {
        let (on_shutdown, fallback) = (Arc::clone(&ctx.callbacks.on_shutdown), Arc::clone(&ctx.callbacks.on_shutdown));
        if let Err(err) = std::thread::Builder::new().name("jimubots-shell-shutdown".into()).spawn(move || { std::thread::sleep(SHUTDOWN_DELAY); on_shutdown(); }) {
            eprintln!("[jimubots-shell] WARN: 启动延迟退出线程失败：{err}");
            fallback();
        }
    }
}

/// 绑定 `127.0.0.1:<control_port>` 并在独立后台线程启动极简 HTTP/1.1 控制服务。
pub fn try_start_control_api(control_port: u16, callbacks: ControlCallbacks) -> Result<ControlApiHandle, String> {
    let listener = TcpListener::bind((LOOPBACK_BIND_HOST, control_port)).map_err(|e| format!("绑定 {LOOPBACK_BIND_HOST}:{control_port} 失败：{e}"))?;
    let bound_port = listener.local_addr().map(|a| a.port()).unwrap_or(control_port);
    let (ctx, stop_flag) = (Arc::new(ControlContext::new(callbacks)), Arc::new(AtomicBool::new(false)));
    let (t_stop, t_ctx) = (Arc::clone(&stop_flag), Arc::clone(&ctx));
    let thread = std::thread::Builder::new().name("jimubots-control-api".into()).spawn(move || while !t_stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, peer)) if !t_stop.load(Ordering::SeqCst) => handle_connection(stream, peer, &t_ctx),
            Ok(_) => break,
            Err(e) if matches!(e.kind(), ErrorKind::Interrupted | ErrorKind::WouldBlock | ErrorKind::ConnectionAborted | ErrorKind::ConnectionReset) => continue,
            Err(err) => { if !t_stop.load(Ordering::SeqCst) { eprintln!("[jimubots-shell] WARN: 控制 API 监听异常退出：{err}"); } break; }
        }
    }).map_err(|e| format!("启动控制 API 后台线程失败：{e}"))?;
    Ok(ControlApiHandle { port: bound_port, stop_flag, thread: Some(thread) })
}

/// 向壳子控制日志文件最佳努力追加单行诊断日志（自动确保父目录存在）。
pub fn append_control_log(log_path: &Path, line: &str) {
    if let Some(p) = log_path.parent() { let _ = fs::create_dir_all(p); }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_path) { let _ = writeln!(f, "{line}"); }
}

/// 启动本机回环控制 API；若端口被占用则仅记录告警并放行壳子正常启动（返回 `None`）。
pub fn start_control_api(control_port: u16, callbacks: ControlCallbacks, log_path: Option<&Path>) -> Option<ControlApiHandle> {
    match try_start_control_api(control_port, callbacks) {
        Ok(handle) => {
            if let Some(p) = log_path { append_control_log(p, &format!("[jimubots-shell] 控制 API 已监听 http://{LOOPBACK_BIND_HOST}:{}", handle.port())); }
            Some(handle)
        }
        Err(err) => {
            let warn = format!("[jimubots-shell] WARN: 控制 API 未启用（{err}），壳子继续正常启动");
            eprintln!("{warn}");
            if let Some(p) = log_path { append_control_log(p, &warn); }
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    use std::sync::atomic::AtomicUsize;
    use std::time::Instant;

    fn send_raw(port: u16, raw_req: &str) -> (u16, String) {
        let mut s = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_secs(2)).expect("connect");
        let _ = (s.set_read_timeout(Some(Duration::from_secs(2))), s.set_write_timeout(Some(Duration::from_secs(2))));
        s.write_all(raw_req.as_bytes()).and_then(|()| s.flush()).expect("write");
        let mut raw = Vec::new();
        s.read_to_end(&mut raw).expect("read");
        let split = raw.windows(4).position(|w| w == b"\r\n\r\n").expect("sep");
        let code = String::from_utf8_lossy(&raw[..split]).lines().next().and_then(|l| l.split_whitespace().nth(1)).and_then(|c| c.parse().ok()).expect("code");
        (code, String::from_utf8_lossy(&raw[split + 4..]).into_owned())
    }

    fn send_http(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, String) {
        let mut req = format!("{method} {path} HTTP/1.1\r\n");
        if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) { req.push_str(&format!("Host: 127.0.0.1:{port}\r\n")); }
        for (k, v) in headers { req.push_str(&format!("{k}: {v}\r\n")); }
        if !body.is_empty() || method == "POST" { req.push_str(&format!("Content-Length: {}\r\n", body.len())); }
        req.push_str("\r\n");
        req.push_str(body);
        send_raw(port, &req)
    }

    fn base_callbacks() -> ControlCallbacks {
        ControlCallbacks {
            shell_version: "0.8.001".into(), server_port: Arc::new(|| 30186),
            on_reload: Arc::new(|| {}), on_shutdown: Arc::new(|| {}), on_notify: Arc::new(|_| true), on_attention: Arc::new(|| true),
            on_open_window: Arc::new(|_| OpenWindowOutcome { ok: true, ..Default::default() }),
            on_theme: Arc::new(|p| ThemeOutcome { ok: true, theme: p.theme, backdrop: p.backdrop, applied: "fallback".into(), degraded: false, changed: false, forced: None, reason: None }),
        }
    }

    #[test]
    fn parse_http_request_and_route_dispatch_cover_all_routes() {
        for (raw, exp) in [
            ("GET /shell/health?ts=123 HTTP/1.1\r\nHost: 127.0.0.1:30185", ControlRoute::Health),
            ("post /shell/shutdown HTTP/1.1\r\nContent-Length: 0", ControlRoute::Shutdown),
            ("POST /shell/reload HTTP/1.1", ControlRoute::Reload), ("POST /shell/notify HTTP/1.1", ControlRoute::Notify),
            ("POST /shell/open-window HTTP/1.1\r\nOrigin: http://127.0.0.1:30186", ControlRoute::OpenWindow),
            ("POST /shell/theme HTTP/1.1\r\nOrigin: http://127.0.0.1:30186", ControlRoute::Theme),
            ("GET /unknown/path HTTP/1.1", ControlRoute::NotFound),
        ] {
            let r = parse_http_request(raw.as_bytes()).expect(raw);
            assert_eq!(route_request(&r.method, &r.path), exp);
        }
        for (m, p, exp) in [
            ("GET", "/shell/shutdown", ControlRoute::MethodNotAllowed("POST")), ("GET", "/shell/reload", ControlRoute::MethodNotAllowed("POST")),
            ("GET", "/shell/notify", ControlRoute::MethodNotAllowed("POST")), ("POST", "/shell/attention", ControlRoute::Attention),
            ("GET", "/shell/attention", ControlRoute::MethodNotAllowed("POST")), ("GET", "/shell/open-window", ControlRoute::MethodNotAllowed("POST, OPTIONS")),
            ("GET", "/shell/theme", ControlRoute::MethodNotAllowed("POST, OPTIONS")), ("POST", "/shell/health", ControlRoute::MethodNotAllowed("GET")),
        ] { assert_eq!(route_request(m, p), exp); }
        for bad in [&b""[..], b"BROKEN_LINE", b"GET /shell/health FTP/1.0"] { assert!(parse_http_request(bad).is_err()); }
    }

    #[test]
    fn loopback_peer_check_rejects_non_loopback_with_403() {
        let lan = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 88)), 51236);
        assert!(is_loopback_peer(&SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51234)) && is_loopback_peer(&SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 51235)));
        assert!(!is_loopback_peer(&lan) && !is_loopback_peer(&SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 51237)));
        let hits = Arc::new(AtomicUsize::new(0));
        let (h1, h2) = (Arc::clone(&hits), Arc::clone(&hits));
        let ctx = ControlContext::new(ControlCallbacks {
            on_reload: Arc::new(move || { h1.fetch_add(1, Ordering::SeqCst); }),
            on_shutdown: Arc::new(move || { h2.fetch_add(1, Ordering::SeqCst); }),
            ..base_callbacks()
        });
        let req = ControlHttpRequest { method: "POST".into(), path: "/shell/shutdown".into(), host: Some("127.0.0.1:30185".into()), origin: None, sec_fetch_site: None, body: String::new() };
        let (resp, shut) = dispatch_for_peer(&lan, &req, &ctx);
        assert_eq!((resp.status_code, resp.body.as_str(), shut, hits.load(Ordering::SeqCst)), (403, r#"{"ok":false,"error":"forbidden"}"#, false, 0));
    }

    #[test]
    fn loopback_http_server_handles_health_reload_shutdown_attention_and_404() {
        assert_eq!(DEFAULT_SHELL_CONTROL_PORT, 30185);
        let (r_hits, s_hits, a_hits) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (rh, sh, ah) = (Arc::clone(&r_hits), Arc::clone(&s_hits), Arc::clone(&a_hits));
        let handle = try_start_control_api(0, ControlCallbacks {
            on_reload: Arc::new(move || { rh.fetch_add(1, Ordering::SeqCst); }),
            on_shutdown: Arc::new(move || { sh.fetch_add(1, Ordering::SeqCst); }),
            on_attention: Arc::new(move || { ah.fetch_add(1, Ordering::SeqCst); true }),
            ..base_callbacks()
        }).expect("start api");
        let port = handle.port();
        assert!(port > 0);
        assert_eq!(send_http(port, "GET", "/shell/health", &[("Connection", "keep-alive")], ""), (200, r#"{"ok":true,"shellVersion":"0.8.001","serverPort":30186}"#.into()));
        assert_eq!(send_http(port, "POST", "/shell/reload", &[], "{}"), (200, r#"{"ok":true,"reloaded":true}"#.into()));
        assert_eq!(send_http(port, "GET", "/shell/does-not-exist", &[], ""), (404, r#"{"ok":false,"error":"not_found"}"#.into()));
        assert_eq!(send_http(port, "GET", "/shell/shutdown", &[], "").0, 405);
        assert_eq!(send_http(port, "POST", "/shell/attention", &[], ""), (200, r#"{"ok":true,"flashed":true}"#.into()));
        assert_eq!(send_http(port, "GET", "/shell/attention", &[], ""), (405, r#"{"ok":false,"error":"method_not_allowed"}"#.into()));
        assert_eq!((r_hits.load(Ordering::SeqCst), s_hits.load(Ordering::SeqCst), a_hits.load(Ordering::SeqCst)), (1, 0, 1));

        let started = Instant::now();
        assert_eq!(send_http(port, "POST", "/shell/shutdown", &[], ""), (200, r#"{"ok":true,"shuttingDown":true}"#.into()));
        let deadline = Instant::now() + Duration::from_secs(2);
        while s_hits.load(Ordering::SeqCst) == 0 && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(10)); }
        assert!(s_hits.load(Ordering::SeqCst) == 1 && started.elapsed() >= Duration::from_millis(80));
    }

    #[test]
    fn start_control_api_warns_and_does_not_fail_when_port_is_occupied() {
        let occupied = TcpListener::bind(("127.0.0.1", 0)).expect("bind occupied");
        let log_dir = std::env::temp_dir().join(format!("jimubots-control-api-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&log_dir);
        let log_path = log_dir.join("shell-control.log");
        assert!(start_control_api(occupied.local_addr().unwrap().port(), base_callbacks(), Some(&log_path)).is_none());
        assert!(fs::read_to_string(&log_path).expect("read log").contains("WARN"));
        let _ = fs::remove_dir_all(&log_dir);
    }

    #[test]
    fn shell_notify_open_window_and_theme_endpoints_validate_origin_and_payloads() {
        let (n_cap, o_cap, t_cap) = (Arc::new(std::sync::Mutex::new(Vec::new())), Arc::new(std::sync::Mutex::new(Vec::new())), Arc::new(std::sync::Mutex::new(Vec::new())));
        let (nc, oc, tc) = (Arc::clone(&n_cap), Arc::clone(&o_cap), Arc::clone(&t_cap));
        let handle = try_start_control_api(0, ControlCallbacks {
            on_notify: Arc::new(move |p| { nc.lock().unwrap().push(p); true }),
            on_open_window: Arc::new(move |p| {
                if p.url.starts_with("javascript:") { return OpenWindowOutcome { ok: false, reason: Some("已拦截不安全协议：javascript:".into()), ..Default::default() }; }
                oc.lock().unwrap().push(p.clone());
                OpenWindowOutcome { ok: true, label: Some("prog-aobb-12345678".into()), kind: Some("program".into()), url: Some(p.url), reused: Some(false), reason: None }
            }),
            on_theme: Arc::new(move |p| {
                tc.lock().unwrap().push(p.clone());
                ThemeOutcome { ok: true, theme: p.theme, backdrop: p.backdrop, applied: "fallback".into(), degraded: p.backdrop != BackdropKind::None, changed: true, forced: None, reason: Some("test_fallback".into()) }
            }),
            ..base_callbacks()
        }).expect("start api");
        let port = handle.port();

        let long_json = format!(r#"{{"title":"{}","body":"{}","url":"https://127.0.0.1:30186/ctlist/"}}"#, "标".repeat(150), "正".repeat(600));
        assert_eq!(send_http(port, "POST", "/shell/notify", &[("Content-Type", "application/json")], &long_json), (200, r#"{"ok":true,"delivered":true}"#.into()));
        let got_n = n_cap.lock().unwrap().clone();
        assert_eq!((got_n.len(), got_n[0].title.chars().count(), got_n[0].body.chars().count(), got_n[0].url.as_deref()), (1, MAX_NOTIFY_TITLE_CHARS, MAX_NOTIFY_BODY_CHARS, Some("https://127.0.0.1:30186/ctlist/")));
        for bad in ["{not-valid-json", r#"{"title":"   ","body":""}"#, r#"{"title":"提醒","body":"正文","url":"javascript:alert(1)"}"#] {
            assert_eq!(send_http(port, "POST", "/shell/notify", &[], bad), (400, r#"{"ok":false,"error":"invalid_payload"}"#.into()));
        }
        assert_eq!(send_http(port, "GET", "/shell/notify", &[], ""), (405, r#"{"ok":false,"error":"method_not_allowed"}"#.into()));

        let open_ok = r#"{"url":"http://127.0.0.1:30098/","title":"AOBB 控制台","name":"aobb-console"}"#;
        let (st, bd) = send_http(port, "POST", "/shell/open-window", &[("Origin", "http://127.0.0.1:30186")], open_ok);
        assert!(st == 200 && bd.contains(r#""ok":true"#) && bd.contains(r#""label":"prog-aobb-12345678""#));
        assert_eq!(send_http(port, "OPTIONS", "/shell/open-window", &[("Origin", "http://127.0.0.1:30186")], "").0, 204);
        assert_eq!(send_http(port, "POST", "/shell/open-window", &[("Origin", "https://evil.example")], open_ok), (403, r#"{"ok":false,"error":"forbidden_origin"}"#.into()));
        assert_eq!(send_http(port, "POST", "/shell/open-window", &[], r#"{"url":"javascript:alert(1)"}"#).0, 400);

        let theme_ok = r#"{"theme":"dark","backdrop":"mica"}"#;
        let (st, bd) = send_http(port, "POST", "/shell/theme", &[("Origin", "http://127.0.0.1:30186")], theme_ok);
        assert!(st == 200 && bd.contains(r#""ok":true"#) && bd.contains(r#""applied":"fallback""#) && bd.contains(r#""backdrop":"mica""#));
        assert_eq!(send_http(port, "OPTIONS", "/shell/theme", &[("Origin", "http://tauri.localhost")], "").0, 204);
        assert_eq!(send_http(port, "POST", "/shell/theme", &[("Origin", "https://evil.example")], theme_ok), (403, r#"{"ok":false,"error":"forbidden_origin"}"#.into()));
        assert_eq!(send_http(port, "POST", "/shell/theme", &[("Origin", "http://127.0.0.1:30186")], r#"{"theme":"dark","backdrop":"frosted99"}"#), (400, r#"{"ok":false,"error":"invalid_backdrop"}"#.into()));
        assert_eq!(send_http(port, "GET", "/shell/theme", &[], "").0, 405);
        assert_eq!((n_cap.lock().unwrap().len(), o_cap.lock().unwrap().len(), t_cap.lock().unwrap().len()), (1, 1, 1));
    }

    #[test]
    fn host_allowlist_and_sec_fetch_site_block_dns_rebinding_and_csrf() {
        for h in ["127.0.0.1:30185", "127.0.0.1", "localhost:30185", "LOCALHOST", "[::1]:30185", "[::1]"] { assert!(is_allowed_loopback_host(h), "{h}"); }
        for h in ["evil.com:30185", "127.0.0.1.evil.com:30185", "127.0.0.1:0", "127.0.0.1:abc", "", "192.168.1.10:30185"] { assert!(!is_allowed_loopback_host(h), "{h}"); }

        let hits = Arc::new(AtomicUsize::new(0));
        let rh = Arc::clone(&hits);
        let handle = try_start_control_api(0, ControlCallbacks { on_reload: Arc::new(move || { rh.fetch_add(1, Ordering::SeqCst); }), ..base_callbacks() }).expect("start api");
        let port = handle.port();
        for host in ["127.0.0.1:30185", &format!("127.0.0.1:{port}"), "localhost:30185", "[::1]:30185"] {
            let (st, bd) = send_http(port, "GET", "/shell/health", &[("Host", host), ("Sec-Fetch-Site", "same-site")], "");
            assert!(st == 200 && bd.contains(r#""ok":true"#), "{host}");
        }
        for (m, p, h, b, exp) in [
            ("POST", "/shell/reload", &[("Host", "evil.com:30185")][..], "", (403, r#"{"ok":false,"error":"forbidden_host"}"#)),
            ("POST", "/shell/reload", &[("Sec-Fetch-Site", "cross-site")][..], "", (403, r#"{"ok":false,"error":"forbidden_cross_site"}"#)),
            ("GET", "/shell/health", &[("Sec-Fetch-Site", "cross-site")][..], "", (403, r#"{"ok":false,"error":"forbidden_cross_site"}"#)),
        ] { assert_eq!(send_http(port, m, p, h, b), (exp.0, exp.1.into())); }
        assert_eq!(send_raw(port, "GET /shell/health HTTP/1.1\r\n\r\n"), (403, r#"{"ok":false,"error":"forbidden_host"}"#.into()));
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }
}
