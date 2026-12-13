<div align="center">

# 🧱 JimuBots (积木 AI)

**A rules-first, local-first, modular AI Agent platform with a minimal core skeleton and built-in P0 security guardrails.**

[![Release](https://img.shields.io/github/v/release/liuxingpluck/jimubots?color=2563eb&label=Release)](https://github.com/liuxingpluck/jimubots/releases)
[![Build All Platforms](https://img.shields.io/github/actions/workflow/status/liuxingpluck/jimubots/release.yml?label=CI%20Build)](https://github.com/liuxingpluck/jimubots/actions/workflows/release.yml)
[![Runtime](https://img.shields.io/badge/Runtime-Bun%201.3%2B%20%7C%20Tauri%20v2-10b981)](#architecture--repository-layout)
[![Core Skeleton](https://img.shields.io/badge/Core%20Skeleton-589%2F600%20LOC-7c3aed)](#what-is-jimubots)
[![Security](https://img.shields.io/badge/Security-SEC--01%20~%20SEC--05-ef4444)](#security-guardrails)

[简体中文](./README.md) | **English**

</div>

---

## ✨ What is JimuBots?

**JimuBots** is a desktop and headless-server AI Agent collaboration platform built on **"minimal immutable core + hot-pluggable capability modules"**:

- **🪶 Minimal 4-File Core Skeleton (`589 / 600` pure LOC hard budget)**: Powered by `Cordis 4` dependency injection and `Fastify 5`. The core consists strictly of `Main.ts`, `Resources.ts`, `sessions/Sessions.ts`, and `Tools.ts`, guarded by custom ESLint rules (`JM001–JM012`, `max-depth <= 3`) and `Check_Skeleton.ts`.
- **🧩 12 Native TypeScript Plugins**: Single-source `drizzle-orm` schemas with atomic SQLite transactions covering `builtin-tools`, `aobb` (multi-instance browser control), `store`, `session-store`, `model-runner` (OpenAI-compatible + `agy-cli`), `bots`, `workspaces`, `checklist`, `decision` (voice intent, thinking graph & Obsidian-compatible KB Vault), `scheduler`, `ch_web_api`, and `ch_feishu`.
- **🗺️ Unified `@xyflow/react` Canvas + `@tiptap/*` Editor + `React.lazy` Bundles**: Desktop and mobile (`/m/`) live together under `web/` with lazy route code-splitting (~188.5 KiB desktop entry JS, ~116.0 KiB mobile entry JS).
- **🖥️ Lightweight Tauri v2 Shell + Bun Single-File Sidecar**: Uses the OS native WebView with zero-C-drive portable storage on Windows and zero-downtime staging hot-swapping (`:30089` / `:30189`).
- **🛡️ Native P0 Security Guardrails (`SEC-01` – `SEC-05`)**: Real socket-IP loopback checks (immune to `X-Forwarded-For` spoofing), `realpath` workspace sandboxing, SSRF defense, and automatic credential redaction.

---

## 📦 Download & Quick Start

Download pre-built, zero-secret releases from the **[GitHub Releases page](https://github.com/liuxingpluck/jimubots/releases)** (`SHA256SUMS.txt` included):

| Platform | Recommended Package | How to Run |
| --- | --- | --- |
| **macOS Apple Silicon (M1–M4)** | `JimuBots-v*-macos-arm64.dmg` | Open `.dmg` and drag the app into `Applications` |
| **macOS Intel (x86_64)** | `JimuBots-v*-macos-x64.dmg` | Open `.dmg` and drag the app into `Applications` |
| **Windows (x64)** | `JimuBots-v*-windows-x64-portable.zip` | Extract anywhere on a non-system drive and launch `jimubots.exe` |
| **Linux Desktop (x64)** | `JimuBots-v*-linux-x64-desktop.tar.gz` | Extract and run `./jimubots` |
| **Linux Headless Server (x64)** | `JimuBots-v*-linux-x64-server.tar.gz` | Extract and run `./runtime/jimubots-server serve --data ./jimubotsData` |

---

## 🛠️ Developer Guide

### Prerequisites
- **Bun** `>= 1.3.14`
- **Node.js** `>= 22.19.0` (ESLint 10 & TypeScript type-checking)
- **Rust** `>= 1.77.2` + Tauri v2 CLI (only for compiling the desktop shell)

### Local Setup & Full Verification

```bash
# 1. Install dependencies
bun install

# 2. Create a local config from the template (ignored by git)
mkdir -p jimubotsData
cp config.example.yaml jimubotsData/config.yaml

# 3. Build desktop & mobile frontend bundles (dist/web/ and dist/web-mobile/)
bun web/Build_Web.ts

# 4. Run full typecheck, lint, skeleton audit & 25 offline regression probe suites
bun run typecheck
bun run typecheck:checks
bun run typecheck:web
bun x eslint "src/**/*.ts" "src/**/*.js" "srcChecks/**/*.ts"
bun run lint:web
bun ztools/check-rules/Check_Skeleton.ts
bun srcChecks/Check_App.ts

# 5. Start the local server (bound to 127.0.0.1:30086 by default)
bun run dev
```

### Compile Single-File Backend & Desktop Shell

```bash
# Compile standalone backend binary with compile-time __loc source-location plugin
bun scripts/Build_S8_Server.ts

# Compile Tauri v2 desktop shell
bun scripts/Build_Shell.ts
```

---

## 🧩 Architecture & Repository Layout

```text
jimubots/
├── src/                        # Core backend (54 native TypeScript modules)
│   ├── Main.ts                 # Core #1: Cordis 4 app assembly & graceful shutdown
│   ├── Resources.ts            # Core #2: Lossless config.yaml loading & manifest registry
│   ├── Tools.ts                # Core #3: Tool registry & before-tool gate
│   ├── sessions/
│   │   ├── Sessions.ts         # Core #4: Unified session state machine & LRU cache
│   │   └── SessionRuntime.ts   # Single-loop mutex & 40-step 4-gate execution loop
│   ├── Bus.ts                  # Strongly-typed Bus facade with O(1) Map boundary checks
│   ├── Serve.js / ServeCore.ts # HTTP server entry & signal shutdown
│   ├── trace/                  # CallSiteResolver, Tracer & two-level session logging
│   ├── types/                  # Types.ts, BusTypes.ts, SessionTypes.ts
│   ├── utils/                  # RecordUtils, ConfigUtils, PathGuard, BoardAndRoomUtils
│   └── plugins/                # 12 plugins (store, session-store, model-runner, bots, workspaces, checklist, decision, scheduler, builtin-tools, aobb, ch_web_api, ch_feishu)
├── web/                        # Unified React 19 desktop + mobile (/m/) frontend (@xyflow/react + @tiptap/* + React.lazy)
├── apps/shell/                 # Zero-business-logic Tauri v2 Rust shell (tray, supervisor, hot-swap)
├── srcChecks/                  # Offline architecture gate (Check_App.ts) + ProbeHarness + 5 TS suites
├── srcTools/                   # Pure executable code line counter (Count_Pure_Code.ts)
├── scripts/                    # Standalone binary build, shell build, DB upgrade & clean-release check
├── ztools/                     # Custom ESLint rules (JM001–JM012) & skeleton line-budget auditor
└── docs/                       # Chinese source-reading guide & architecture blueprints
```

---

## 🛡️ Security Guardrails

See [SECURITY.md](./SECURITY.md) for the full security model (`SEC-01`–`SEC-05`).

## 🤝 Contributing & Changelog

- Coding standards & custom rules: [CONTRIBUTING.md](./CONTRIBUTING.md)
- Release history: [CHANGELOG.md](./CHANGELOG.md)
- Source-code walkthrough (Chinese): [docs/源码导读与启动链路详解.md](./docs/%E6%BA%90%E7%A0%81%E5%AF%BC%E8%AF%BB%E4%B8%8E%E5%90%AF%E5%8A%A8%E9%93%BE%E8%B7%AF%E8%AF%A6%E8%A7%A3.md)

---

<div align="center">
  Built with 🧱 by JimuBots Contributors
</div>
