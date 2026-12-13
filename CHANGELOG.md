# XGAI 更新日志

## V1.002 · 2026-12-14

- 启动、收件、会话运行和工作子会话按 A、B、C 排列。日志不再控制插件派发。
- HTTP 需在配置中显式开启 server.enabled，飞书继续读取 channels.feishu.enabled。切换渠道需重启。
- 可读文档跳过底层轨迹请求，原始日志视图跳过调用树。保留原有 JSONL 记录。

## V1.001 · 2026-12-14

- 独立建仓，会话推进集中在 RunSessionFlow.ts，保留 Cordis 插件反馈与工作子会话。
- 提供普通消息与父子会话两条离线调试路径。

## 上游 JimuBots 更新日志

All notable changes to **JimuBots** are documented in this file.
This changelog documents the structured release history of JimuBots (`v0.8.028` – `v0.8.107`).

本文件基于 Git 真实提交记录，整理 JimuBots 自 `v0.8.028` 至 `v0.8.107` 的核心版本演进。

---

## [0.8.107] - 2026-12-09 Full-Repo 55.9% Pure-Code Slimming, Native TS Backend & Readability Upgrade

### Architecture & Performance
- **55.9% Active S8 Pure-Code Reduction (`129,777 -> 57,178` pure lines; Full Repo `-85.0%`)**:
  - Archived legacy S7 directories cleanly to external backup (`jimubots_backup_20261208`) and consolidated single-caller fragmentation across `src/` (`127 -> 54` files, `-58.2%`), `web/` (`208 -> 100` files, `-39.3%`), `srcChecks/` (`28 -> 8` files, `-58.7%`), `apps/shell/` (`21 -> 12` files, `-54.1%`), `scripts/` (`-80.7%`), and `srcTools/` (`-92.2%`).
  - Kept 4-file microkernel skeleton (`Main.ts`, `Resources.ts`, `sessions/Sessions.ts`, `Tools.ts`) at **`589 / 600` pure lines**.
- **100% Native TypeScript Backend & Drizzle Single Source of Truth**:
  - Migrated all backend modules under `src/` to native TypeScript and eliminated triple-defined schemas via `store.registerDrizzleTable` (`drizzle-orm`).
  - Upgraded `Store` with SQLite `WAL` / `synchronous=NORMAL` / prepared statement caching / `store.transaction` atomic writes, boosting `sessionStore` throughput **13.8×** (`70 -> 966 msgs/s`).
- **Bus O(1) Validation & Exact `src/` `file:line` Call-Site Resolution**:
  - Replaced `StaticCallMap` with memoized `src/trace/CallSiteResolver.ts` plus compile-time `__loc` injection in `scripts/Build_S8_Server.ts`, accelerating active Bus tracing **2.39×** (`1,566 -> 3,739 ops/s`) and reducing startup unattached payload files from `267 -> 0` while preserving 100% `src/` `file:line` accuracy.
- **Unified `@xyflow/react` Canvas, `@tiptap/*` Editor & `React.lazy` Dual-Target Bundles**:
  - Consolidated desktop & mobile (`/m/`) inside `web/`, retired duplicate custom 2D canvas engines, pruned dead SCSS (`5,523 -> 2,106` pure lines), and cut desktop entry JS by **92.8%** (`2,630 -> 188.5 KiB`) and standalone `jimubotsS8-server.exe` to `97.51 MiB`.
- **Readability, Nesting & Docs Alignment**:
  - Tightened ESLint `max-depth` hard gate to **3** (flattening control flow to ≤ 2 levels wherever natural), enriched pedagogical Chinese comments with 2-blank-line logical regions across the codebase, and synchronized `docs/源码导读与启动链路详解.md`, `README.md`, `README_EN.md`, `CLAUDE.md`, and `CONTRIBUTING.md`.

---

## [0.8.040] - System 1 Fast Web Decision, Open-Source Governance & Causal Architecture Sync

### Added
- **System 1 Fast Web Decision Engine (`src/plugins/collab/FastDecision.ts`)**: Added stateless `FastDecisionService` (`S0 -> S1 -> S2_RECOMMENDED`) with pure DOM snapshot distillation (`distillCompactDomSnapshot` capped at 80 nodes, 120 chars per field, and 4000 chars total with credential masking and prompt-injection boundary guards), deterministic S0 human-takeover safety gates & single-target matching, zero-tool single-step S1 JSON inference with strict target allowlist validation and automatic S2 fallback, read-only `fast_web_decide` agent tool, and authenticated `POST /api/collab/fast-decide` endpoint.
- **Open-Source Governance Documentation**: Added root-level `SECURITY.md` (security model, default-deny auth, credential redaction, workspace sandbox, command allowlist, SSRF defense, reverse-proxy gateway signature, and private disclosure SLA), `CONTRIBUTING.md` (Bun/Node setup, `JM001`–`JM012` ESLint rules, `480 / 600` microkernel budget, zero-migration rule, and PR checklist), and `CHANGELOG.md`.
- **Interactive Causal Architecture Sync (`web/CausalArchData.ts`)**: Added 7 production architecture nodes covering `v0.8.034`–`v0.8.040` (`Compression.ts`, `BacklinkIndex.ts`, `SessionExport.ts`, `VisionClient.ts`, `JimuMemClient.ts`, `Personas.ts`, `FastDecision.ts`) along with truthful causal edges, cross-chain triad links, and overlap-free canvas layout.
- **Automated Hygiene & Symbol Verification (`tests/V08040_OssDocs_CausalArch.test.ts`, `tests/V08040_System1_FastDecision.test.ts`)**: Added automated regression checks verifying open-source cleanliness across governance docs, 100% file/symbol alignment and non-overlapping layout in `web/CausalArchData.ts`, and S0/S1/S2 web decision safety invariants.

---

## [0.8.039] - Local Vision Sidecar & Session Markdown Export

### Added
- **Loopback Vision Sidecar Bridge (`src/plugins/runtime-tools/VisionClient.ts`)**: Integrated `vision-rs` local sidecar native tools (`getHealth`, `registerFrame`, `findColor`, `findMultiColor`, `colorRatio`, `findTemplate`) restricted strictly to loopback (`127.0.0.1` / `::1` / `localhost`), bypassing environment proxies with timeout guards and graceful offline degradation.
- **One-Click Session Export (`src/plugins/web-api/SessionExport.ts`)**: Added `GET /api/sessions/:id/export?format=md|json` supporting Obsidian-compatible Markdown (escaped YAML frontmatter, recursive credential redaction, collapsible `<details>` tool calls/outputs) and structured JSON with strict role/ownership authorization.

### Security & Hardening
- Hardened vision sidecar URL validation, attachment metadata redaction, and fail-closed member session export isolation.

---

## [0.8.038] - Knowledge Reference Blocks & Interactive Triad Graph

### Added
- **CTList `kb_ref` Knowledge Reference Blocks**: Linked checklist/task blocks directly to Knowledge Base documents.
- **Knowledge Base `?doc=` Deep-Linking**: Enabled direct navigation to specific knowledge documents from tasks and graph nodes.
- **Zero-Dependency SVG Triad Graph**: Added an interactive pure-SVG visualization connecting Knowledge (`kb`), Tasks (`ctlist`), and Memory (`mem`) entities.

---

## [0.8.037] - CTList Full-Text Search, Wikilink Backlinks & Gateway Auth Signature

### Added
- **CTList Server-Side Full-Text Search**: Added server-side search endpoints for fast checklist and task lookup.
- **Knowledge Base Backlink & Triad URN Engine (`src/plugins/knowledge/BacklinkIndex.ts`)**: Introduced a pure Markdown `[[wikilink]]` parser (skipping fenced/inline code) and standalone `kb_links` edge table (`jimu://(kb|ctlist|mem)/...`) with zero legacy table migration and role-aware visibility filtering.

### Security & Hardening
- **Async `scrypt` Authentication**: Upgraded password hashing in the Auth plugin to non-blocking asynchronous `scrypt`.
- **Reverse-Proxy Gateway Signature**: Added HMAC-SHA256 signed gateway identity headers (`x-jimu-proxied`, `x-jimu-gateway-auth`, `x-jimu-gateway-sig`) with constant-time verification and a 60-second clock skew window.

---

## [0.8.036] - HTTP Gzip Compression, Lazy Summaries & Trace Pagination

### Added
- **Transparent HTTP Gzip Compression (`src/plugins/web-api/Compression.ts`)**: Added a zero-dependency Fastify `onSend` Gzip hook (`node:zlib`) with RFC 9110 `Accept-Encoding` quality-factor negotiation, `Vary: Accept-Encoding`, strong-to-weak `ETag` conversion, and strict `text/event-stream` (SSE) exclusion.
- **CTList On-Demand Summary Lazy Loading & `ETag` `304`**: Reduced payload overhead with conditional `304 Not Modified` responses.
- **Trace Pagination**: Slimmed trace list payloads with cursor/pagination support.

### Security & Hardening
- Hardened compression header negotiation, conditional cache validators, and trace payload boundaries.

---

## [0.8.035] - On-Demand Debug Trace Recording

### Added
- **On-Demand `#debug` Trace Recording**: Reduced idle trace overhead by supporting explicit on-demand trace capture.
- **Reverse-Chronological Per-Session Trace Panel**: Improved debugging ergonomics in the right-side workbench inspector.

---

## [0.8.034] - JimuMem Semantic Memory, Stateless Personas & Multi-Session Workspaces

### Added
- **`jimumem` Semantic Memory Client (`src/plugins/memory/JimuMemClient.ts`)**: Added HTTP protocol adapter for the Rust vector-graph memory engine (`fast` / `hybrid` / `graph` search, health probe, ingest, remove) with seamless fallback to local SQLite FTS5 when offline.
- **Disk Markdown Knowledge Base**: Added filesystem-backed Markdown knowledge base support.
- **Stateless Multi-Role Review (`src/plugins/collab/Personas.ts`)**: Added `PersonasService` and `POST /api/personas/review` with 4 generic review roles (`architect`, `security`, `product`, `qa`), zero write tools, zero session persistence, and independent parallel evaluation.
- **Playground Inspector & Probe-First External Programs**: Added interactive architecture/code inspection, four-theme CTList integration, probe-first external program discovery, and multi-session project workspaces.

---

## [0.8.033] - React Flow Causal Architecture Graph & Mobile UI

### Added
- **Interactive Causal Architecture Graph (`web/CausalArchData.ts`, `web/CausalArchView.tsx`)**: Added a 3-pane `@xyflow/react` diagram mapping 4 end-to-end runtime chains (Boot, Channel Message, Patrol Loop, Trace SSE) to real source modules with A→B lineage isolation.
- **Mobile Four-Tab Layout & Speech-to-Text**: Added responsive mobile navigation tabs and voice-to-text input support.
- **Theme & Layout Refinements**: Added warm-paper and celadon palettes along with desktop top/left rail polish.

---

## [0.8.032] - Decision Center, Model Circuit-Breaker & Four-Theme UI

### Added
- **Unified Decision Center (`apps/checklist/DecisionCenter.tsx`)**: Added human-in-the-loop decision cards with recommended options and resolution tracking.
- **Model Circuit-Breaker & Peer API**: Improved multi-provider resilience with automatic failover and peer collaboration APIs.
- **Minimalist Four-Theme UI**: Unified styling across dark, warm-paper, eye-care green, and clean-white themes.

---

## [0.8.031] - Bot Personas, Dual-Log Markdown & Native Media Tools

### Added
- **Bot Persona / SOUL & 100-Message Rolling Window**: Added configurable bot identity prompts, MD5 deduplication, 100-message context windows, and human-readable dual-log Markdown session archives.
- **Feishu Channel Controls**: Added `/stop`, message recall, and outbound file delivery.
- **Native Media Runtime Tools**: Added built-in `image_generate` and `tts_generate` tools.

---

## [0.8.030] - Local Memory Service Port, CTList Concurrency & Inline Media

### Added
- **Trusted Loopback Memory Service (`:30188`)**: Allowed local vector-graph memory service connections without relaxing SSRF protections for operational ports.
- **CTList & Knowledge Base Reliability**: Added default todo view, ABA concurrency guard in CTList, and `409` optimistic lock protection in Knowledge Base.
- **Chat UX**: Added Web Relay status banner, borderless chat layout, and inline media rendering.

---

## [0.8.029] - Feishu Parity, Per-Provider Proxy & Dual-Mode Programs

### Added
- **Feishu Channel Feature Parity**: Unified multi-modal message handling and outbound delivery parity with the web console.
- **Per-Provider Outbound Proxy**: Added granular proxy policy (`inherit` / `direct` / custom local proxy) per model provider.
- **Dual-Mode Program Supervision**: Supported both `managed` subprocess lifecycle and `external_probe` health monitoring.
- **Desktop Shell UI**: Added frameless dark Tauri desktop window styling.

---

## [0.8.028] - Feishu Multi-App, Prefix Routing & Portable Packaging

### Added
- **Feishu Multi-App Support**: Added concurrent multi-application WebSocket long connections with app-bound reply routing to prevent cross-bot delivery.
- **External Collaborator Prefix Routing**: Added configurable prefix-based relay routing rules.
- **Portable Deployment & Process Utilities**: Added portable distribution packaging scripts and local supervision tools (`ztools/dsh-control`, `ztools/sys-watch`).
