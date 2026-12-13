# Security Policy / 安全策略

JimuBots treats security as an architectural baseline rather than an afterthought. Core security controls are enforced across `src/plugins/ch_web_api/HttpCore.ts`, `src/utils/PathGuard.ts`, `src/utils/RecordUtils.ts`, and `src/plugins/ch_web_api/StaticServe.ts`, and validated by automated offline probes (`bun scripts/checks/Check_App.ts`) on every release.

JimuBots 将安全性视为原生架构底线而非事后补丁。核心防线统一收敛于 `src/plugins/ch_web_api/HttpCore.ts`、`src/utils/PathGuard.ts`、`src/utils/RecordUtils.ts` 与 `src/plugins/ch_web_api/StaticServe.ts`，并在每次发布前通过自动化离线安全回归探针（`bun scripts/checks/Check_App.ts`）验证。

---

## Supported Versions / 支持的安全更新版本

| Version | Supported | Notes |
| --- | --- | --- |
| `0.8.x` | Yes | Active security patches and hardening releases |
| `< 0.8.0` | No | Upgrade to the latest `0.8.x` release |

---

## Security Model Overview / 安全模型总览

### 1. Default-Deny Authentication & Role Isolation（默认拒绝鉴权与角色隔离）
- **Loopback-first ergonomics vs. remote mandatory auth**: The server binds to `127.0.0.1` by default and ships with zero pre-filled production secrets (`config.example.yaml`). Direct local loopback requests (`127.0.0.1` / `::1`, never trusting spoofed `X-Forwarded-For` headers) provide seamless single-machine local console access, while **all remote / non-loopback requests** enforce mandatory authentication and fail closed by default.
- **Strict verification**: All remote requests must authenticate via `Authorization: Bearer <token>`, `X-Jimu-Token`, or verified account session tokens backed by asynchronous `scrypt` password hashing and constant-time comparisons (`crypto.timingSafeEqual`).
- **Role-based boundaries**: Distinct `AuthRole` levels — `boss_admin`（管理员）、`member`（成员）、`guest`（只读访客）、`worker_relay`（受限外部协同节点令牌） — enforce least-privilege access. Unauthenticated (`anonymous`) remote requests receive `401`; unauthorized cross-user, guest, or relay operations fail closed with `403`.
- **No self-approval**: Approval execution (`decideApproval`), command execution, configuration writes, and service restart/shutdown endpoints strictly enforce verified identity and never accept spoofed headers or IP-only trust flags.
- **Loopback CSRF & DNS rebinding protection**: State-changing loopback requests validate `Origin` / `Host` boundaries.

### 2. Credential Redaction & Anti-Hijacking（凭据脱敏与密钥防劫持）
- **Automatic recursive redaction**: Sensitive keys (`password_scrypt`, `password_sha256`, `api_key`, `token`, `app_secret`, `authorization`, `private_key`, etc.) and inline secret patterns are redacted across HTTP responses, trace storage, and Markdown audit logs (`src/utils/RecordUtils.ts`, `src/utils/ConfigUtils.ts`).
- **Provider URL change guard**: Updating an upstream model provider's `base_url` refuses to unmask or reuse any previously saved `api_key`; a fresh key must be explicitly provided to prevent credential exfiltration to attacker-controlled relays.
- **Local-only server mutation**: Modifying server bind host, port, or primary auth tokens requires both verified admin privileges and loopback origin (`isLocal`).

### 3. Workspace Path Sandbox（工作区路径沙箱）
- **Input boundary rejection**: File read, search, and directory enumeration tools reject `..` traversal segments, absolute paths, and Windows drive-letter prefixes before touching the filesystem.
- **Canonical realpath verification**: Every candidate file path is verified with `fs.realpathSync` to ensure it remains strictly inside the authorized workspace root. Symlink escapes are silently skipped without disclosing host filesystem layout.

### 4. Command Allowlist & Injection Prevention（命令白名单与防注入）
- **Static self-check allowlist**: Non-interactive verification commands and shell execution are guarded by workspace root `realpath(cwd)` checks and dangerous metacharacter rejection (`src/plugins/builtin-tools/FileAndCmdOps.ts`).
- **Metacharacter & shell-chain rejection**: Commands containing `\r`, `\n`, `$`, backticks, `%`, `;`, `|`, `&`, or implicit `cd` directory switching are rejected at the entry gate.

### 5. SSRF Protection & Bounded Outbound Fetch（SSRF 防护与外联资源上限）
- **Unified URL validator**: Outbound requests require verified callers, allow only `http:` / `https:`, block embedded credentials (`user:pass@`), block cloud metadata / link-local / unspecified ranges (`169.254.0.0/16`, `fe80::/10`, `0.0.0.0/8`, `::`, `fd00:ec2::254`), block reserved local operations port ranges (`30085–30089`, `30185–30189`), perform DNS re-verification, and prohibit automatic 3xx redirects (`redirect: 'manual'`).
- **Bounded remote media**: Remote media fetches enforce a strict **32 MiB** payload cap and MIME allowlist.
- **Strict loopback sidecars**: Local companion bridges (`src/plugins/aobb/Index.ts`, `src/plugins/ch_web_api/ApiRoutes.ts`, `src/plugins/ch_web_api/VgrRoutes.ts`) restrict loopback services to `127.0.0.1` / `::1` / `localhost` with bounded timeouts.

### 6. Reverse-Proxy Gateway Signature（反向代理网关签名）
- Internal reverse-proxied requests (such as the Knowledge Base gateway) carry signed identity assertions in `x-jimu-proxied`, `x-jimu-gateway-auth` (base64url JSON payload), and `x-jimu-gateway-sig` (HMAC-SHA256 hex digest).
- Downstream verification performs constant-time HMAC validation and enforces a **60-second clock skew window**, preventing header spoofing and loopback privilege escalation.

---

## Reporting a Vulnerability / 漏洞私密披露流程

**Please do NOT report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

**请勿通过公开 Issue、讨论区或 Pull Request 披露任何安全漏洞。**

To report a vulnerability privately:
1. Open the repository's **Security** tab on GitHub and click **Report a vulnerability** (GitHub Private Vulnerability Reporting / Security Advisory).
2. Provide as much of the following as possible:
   - Affected JimuBots version / commit hash and runtime environment (Bun / Node.js / OS).
   - Clear reproduction steps or a minimal proof of concept (PoC).
   - Potential security impact (authentication bypass, privilege escalation, SSRF, RCE, credential exposure, etc.).
   - Optional suggested patch or mitigation.

---

## Response SLA & Disclosure Policy / 响应 SLA 与协调披露

| Milestone | Target SLA |
| --- | --- |
| Initial acknowledgement（确认收悉） | Within **48 hours** (2 business days) |
| Triage & severity confirmation（分级复现） | Within **5 business days** |
| Fix for Critical / High vulnerabilities（高危修复） | Target **7–14 days** |
| Fix for Medium / Low vulnerabilities（中低危修复） | Target **30 days** or next minor release |

We follow coordinated vulnerability disclosure: once a patch is released, we publish a concise security advisory and credit the reporter (unless anonymity is requested).
