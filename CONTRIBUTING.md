# Contributing to JimuBots / 贡献指南

Thank you for your interest in contributing to **JimuBots**! JimuBots is a rules-first, microkernel-based multi-agent bot platform built on Cordis 4, Fastify 5, Drizzle ORM, React 19, `@xyflow/react`, `@tiptap/*`, and TypeScript.

欢迎参与 **JimuBots** 开源贡献！请先了解以下开发环境、架构红线、代码规范与 PR 验收清单。

---

## 1. Development Environment / 开发环境

### Prerequisites（运行环境要求）
- **Node.js**: `>= 22.19.0`
- **Bun**: `>= 1.3.14`
- **Rust**: `>= 1.77.2` + Tauri v2 CLI（仅构建 `apps/shell/` 桌面壳时需要）

### Quick Setup（本地启动）
```bash
# 1. Install dependencies
bun install

# 2. Create a local config inside the default data directory (never commit real tokens/keys)
mkdir -p jimubotsData && cp config.example.yaml jimubotsData/config.yaml

# 3. Build desktop & mobile frontend bundles (dist/web/ & dist/web-mobile/, zero external CDN)
bun web/Build_Web.ts

# 4. Start the local server (defaults to 127.0.0.1:30086; pass --data <dir> to customize data directory)
bun run dev
```

> **Windows (PowerShell 5.1) Note**: Chain commands with `;` and check `$LASTEXITCODE` instead of `&&`.

---

## 2. Architecture Redlines / 架构红线

### Minimal Microkernel Budget (`<= 600` Pure-Code Lines)
JimuBots enforces a strict microkernel boundary across its **4 core skeleton files**:
- `src/Main.ts`
- `src/Resources.ts`
- `src/sessions/Sessions.ts`
- `src/Tools.ts`

1. **Pure-code line cap**: The combined non-comment, non-blank line count of these 4 files must remain **≤ 600 lines** (current: **589 / 600** lines). Chinese comments and blank lines do NOT count against this cap — never delete comments to save lines.
2. **One-way dependency**: Core skeleton files must **never** import from `src/plugins/**` (only `src/Main.ts` mounts `src/plugins/Index.ts`).
3. **Bus boundary**: All cross-plugin calls, readonly reads, and events go through `src/Bus.ts` (`CallFn` / `ReadVal` / `Emit` / `On`).
4. **Drizzle single source of truth**: Every SQLite table is defined once with `drizzle-orm/sqlite-core` and registered via `store.registerDrizzleTable` (offline schema upgrades live in `scripts/Db_Upgrade.js`).

Verify anytime with:
```bash
bun ztools/check-rules/Check_Skeleton.ts
```

### Open-Source Cleanliness（开源净度规范）
All source code, UI strings, comments, probes, and documentation must remain 100% generic open-source material (no personal secrets, private LAN IPs, hardcoded workstation drive paths, or real API keys/tokens).

---

## 3. Coding Standards & ESLint Gate / 代码规范与门禁

JimuBots runs ESLint 10 Flat Config (`eslint.config.mjs` for backend & checks, `web/eslint.config.mjs` for frontend) with readability and architecture guardrails enforced at **`error`** level:

| Rule | Enforcement Summary |
| --- | --- |
| `JM001` | Only simple single-line ternaries (`<= 105` chars, non-nested, at most 1 logical operator) are allowed; use clear `if` blocks otherwise. |
| `max-depth` | Hard max **3 levels** of control-flow nesting (`if`/`for`/`while`/`switch`); prefer flattening to **≤ 2 levels** via early `return`/`continue` guard clauses when clean in-place. |
| `JM007` | No hardcoded machine-specific absolute paths in source literals. |
| `JM009` | Max line width **120 characters**; no `await` nested inside call arguments. |
| `JM011` | Aligned trailing `/** 中文说明 */` comments on `interface` and inline object-type members. |
| `JM012` | Adjacent Chinese JSDoc (`/** ... */`) required above every function, method, and constructor. |

Additional readability conventions:
- **Two-blank-line visual regions inside functions**: Group tightly related statements of one step together, separate distinct logical regions with **two blank lines**, and open each region with a brief Chinese comment (`// 1. ...`).
- Keep `web/` bundles **zero external CDN** and preserve `React.lazy` code-splitting, `@xyflow/react`, and `@tiptap/*`.

---

## 4. Running Full Verification / 运行全量门禁与自检

```bash
# 1. TypeScript strict type-checks (backend, checks, frontend)
bun run typecheck
bun run typecheck:checks
bun run typecheck:web

# 2. ESLint guardrails (backend/checks + frontend, including max-depth <= 3 & JM001~JM012)
bun x eslint "src/**/*.ts" "src/**/*.js" "scripts/checks/**/*.ts"
bun run lint:web

# 3. 4-file microkernel pure-code budget (<= 600)
bun ztools/check-rules/Check_Skeleton.ts

# 4. Full offline architecture + 25 functional/security probe suites
bun scripts/checks/Check_App.ts

# 5. Frontend dual-target build + standalone backend build
bun web/Build_Web.ts
bun scripts/Build_S8_Server.ts
```

---

## 5. Pull Request Checklist / PR 提交清单

- [ ] **Scope**: Changes are focused, clear, and avoid unnecessary fragmentation.
- [ ] **Rules Gate**: Both backend/checks ESLint and `bun run lint:web` pass with **0 errors**, and `Check_Skeleton.ts` passes (`<= 600` pure lines).
- [ ] **Type Safety**: `typecheck`, `typecheck:checks`, and `typecheck:web` all pass with **0 errors**.
- [ ] **Comments & Clarity**: Chinese JSDoc (`JM011`/`JM012`) and logical-region comments are updated to match the actual code.
- [ ] **Self-Check**: `bun scripts/checks/Check_App.ts` prints `[Check_App] PASS` (exit `0`).
- [ ] **Build**: `bun web/Build_Web.ts` succeeds with `React.lazy` intact and zero external CDN references.
- [ ] **Security & Hygiene**: Auth, redaction, path sandbox, and SSRF invariants hold (see [SECURITY.md](./SECURITY.md)).
