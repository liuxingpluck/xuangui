# 玄圭 AI · XGAI V1.002

从 [A1 启动](src/Flow_A1_Main.ts) 或 [B1 收件](src/Flow_B1_Message.ts) 读起。推理、重试和工具循环都在 [B3](src/Flow_B3_Turn.ts)。[会话流程与插件接入](docs/会话流程与插件接入.md) 给出断点顺序和日志归属实例。

**升级提醒**　网页和桌面端依赖 HTTP。要使用它们，在已有的 `server` 节中设置 `enabled: true`。飞书读取 `channels.feishu.enabled`。两个开关缺省均关闭，更改后重启。`--port` 只指定端口。请保留已有的地址、鉴权和机器人配置，参考 [配置示例](config.example.yaml)。

首个独立版本为 V1.001。当前展示版本来自 `version.json`，npm、Cargo 和 Tauri 打包版本为 1.0.2。

下方保留上游项目的原始使用说明与发布链接，旧版架构图仅供对照。

<div align="center">

# 🧱 积木 AI · JimuBots

**规则优先、极简骨架、模块化可插拔、原生安全焊死的新一代本地优先 AI Agent 协同平台**

[![Release](https://img.shields.io/github/v/release/liuxingpluck/jimubots?color=2563eb&label=Release)](https://github.com/liuxingpluck/jimubots/releases)
[![Build All Platforms](https://img.shields.io/github/actions/workflow/status/liuxingpluck/jimubots/release.yml?label=CI%20Build)](https://github.com/liuxingpluck/jimubots/actions/workflows/release.yml)
[![Runtime](https://img.shields.io/badge/Runtime-Bun%201.3%2B%20%7C%20Tauri%20v2-10b981)](#技术架构与核心目录)
[![Core Skeleton](https://img.shields.io/badge/Core%20Skeleton-589%2F600%20LOC-7c3aed)](#什么是-jimubots积木-ai)
[![Security](https://img.shields.io/badge/Security-SEC--01%20~%20SEC--05-ef4444)](#安全底线)

**简体中文** | [English](./README_EN.md)

</div>

---

## ✨ 什么是 JimuBots（积木 AI）？

**JimuBots（积木 AI）** 是一套以**「极简核心骨架 + 万物皆可搭积木插拔」**为核心哲学的桌面与服务端一体化 AI Agent 平台：

- **🪶 极简四件套内核（589 / 600 行纯代码硬红线）**：基于 `Cordis 4` 依赖注入与 `Fastify 5` 构建，核心骨架严格仅保留 `Main.ts` / `Resources.ts` / `sessions/Sessions.ts` / `Tools.ts` 四个文件，由自动化 ESLint（含 `max-depth <= 3`、`JM001`~`JM012`）与骨架审计门禁实时守护。
- **🧩 12 个原生 TypeScript 积木插件**：全量采用 `drizzle-orm` 单源建表与原子事务，覆盖 `builtin-tools`、`aobb`（多开浏览器）、`store`、`session-store`、`model-runner`（OpenAI 兼容 + `agy-cli`）、`bots`、`workspaces`、`checklist`、`decision`（语音决策 + 思考图 + Obsidian 镜像知识库）、`scheduler`、`ch_web_api`、`ch_feishu`。
- **🗺️ 统一 `@xyflow/react` 无限画布 + `@tiptap/*` 富文本 + `React.lazy` 双端分包**：PC 端与手机端（`/m/`）统一收敛在 `web/` 内，PC 首屏入口 JS 仅 ~188.5 KiB，手机端入口 JS 仅 ~116.0 KiB。
- **🖥️ Tauri v2 轻壳 + Bun 单文件 Sidecar**：复用系统原生 WebView，内存占用极低；支持 **macOS（Apple Silicon & Intel）**、**Windows（零 C 盘写入绿色便携版）**、**Linux（桌面端 + 无头服务端）** 全平台分发，并具备 `:30089`/`:30189` 安全试跑无感热更新能力。
- **🛡️ 原生焊死的 P0 安全底线（SEC-01 ~ SEC-05）**：远端鉴权强制令牌、防 `X-Forwarded-For` 伪造、工作区路径防穿越、SSRF 私网与云元数据阻断、全链路密钥自动脱敏。

---

## 📸 架构总览与源码导读

- 📘 **完整源码导读与启动链路详解**：[docs/源码导读与启动链路详解.md](./docs/%E6%BA%90%E7%A0%81%E5%AF%BC%E8%AF%BB%E4%B8%8E%E5%90%AF%E5%8A%A8%E9%93%BE%E8%B7%AF%E8%AF%A6%E8%A7%A3.md)

<p align="center">
  <img src="./docs/arch-01-four-domains.png" alt="JimuBots Four Domains Architecture" width="90%" />
</p>

<details>
<summary>点击展开更多架构蓝图（插件全集 & P0 安全护城河）</summary>

<p align="center">
  <img src="./docs/arch-06-plugins-catalog.png" alt="JimuBots Plugins Catalog" width="90%" />
  <br />
  <img src="./docs/arch-07-security-sec01-sec05.png" alt="JimuBots Security SEC-01 to SEC-05" width="90%" />
</p>

</details>

---

## 📦 下载与快速使用（普通用户）

前往 **[GitHub Releases 页面](https://github.com/liuxingpluck/jimubots/releases)** 下载对应平台的预编译干净发行版（所有发行版均由 GitHub Actions 自动零泄露构建，附带 `SHA256SUMS.txt` 校验码）：

| 平台 | 推荐下载包 | 启动方式 |
| --- | --- | --- |
| **macOS Apple Silicon (M1/M2/M3/M4)** | `JimuBots-v*-macos-arm64.dmg` | 打开 `.dmg`，将「积木AI.app」拖入 `Applications` |
| **macOS Intel (x86_64)** | `JimuBots-v*-macos-x64.dmg` | 打开 `.dmg`，将「积木AI.app」拖入 `Applications` |
| **Windows (x64)** | `JimuBots-v*-windows-x64-portable.zip` | 解压到任意非系统盘目录，双击 `jimubots.exe`（零 C 盘写入） |
| **Linux Desktop (x64)** | `JimuBots-v*-linux-x64-desktop.tar.gz` | 解压后运行 `./jimubots` |
| **Linux Server (x64 无头服务端)** | `JimuBots-v*-linux-x64-server.tar.gz` | 解压后运行 `./runtime/jimubots-server serve --data ./jimubotsData` |

> **macOS 首次运行提示（未公证预览包）**：<br>
> 如系统提示「无法验证开发者」或「已损坏，无法打开」，在终端执行一行命令解除隔离属性即可：
> ```bash
> xattr -cr "/Applications/积木AI.app"
> ```

### 首次配置

所有公开安装包均**零内置密钥**，首次使用只需任选其一：
1. 启动后在界面「设置 → 模型供应商」中填入你自己的 API Key；
2. 或复制 `config.example.yaml` 为 `<dataDir>/config.yaml`，按注释配置模型供应商（支持按供应商独立设置 `proxy` 代理地址）。

---

## 🛠️ 开发者快速上手

### 环境要求
- **Bun** `>= 1.3.14`
- **Node.js** `>= 22.19.0`（用于 ESLint 10 与 TypeScript 类型检查）
- **Rust** `>= 1.77.2` + Tauri v2 CLI（仅构建桌面壳子时需要）

### 本地开发与全量门禁校验

```bash
# 1. 安装依赖
bun install

# 2. 复制示例配置（仅本地使用，已被 .gitignore 忽略）
mkdir -p jimubotsData
cp config.example.yaml jimubotsData/config.yaml

# 3. 双端构建 PC + 手机版前端静态资源（dist/web/ 与 dist/web-mobile/）
bun web/Build_Web.ts

# 4. 运行全套类型、规范、骨架与 25 项离线端到端回归自检
bun run typecheck
bun run typecheck:checks
bun run typecheck:web
bun x eslint "src/**/*.ts" "src/**/*.js" "srcChecks/**/*.ts"
bun run lint:web
bun ztools/check-rules/Check_Skeleton.ts
bun srcChecks/Check_App.ts

# 5. 启动本地服务（默认仅监听 127.0.0.1:30086）
bun run dev
```

### 编译后端单文件二进制与桌面壳子

```bash
# 编译单文件后端（内置编译期 __loc 源码定位插件并同步 PC/手机静态页）
bun scripts/Build_S8_Server.ts

# 编译 Tauri v2 桌面守护外壳
bun scripts/Build_Shell.ts
```

---

## 🧩 技术架构与核心目录

```text
jimubots/
├── src/                        # 核心后端（54 个原生 TypeScript 模块）
│   ├── Main.ts                 # 核心四件套 ①：Cordis 4 应用总装与优雅停机
│   ├── Resources.ts            # 核心四件套 ②：无损配置加载、热同步与插件台账
│   ├── Tools.ts                # 核心四件套 ③：工具注册表与关口三前置校验
│   ├── sessions/
│   │   ├── Sessions.ts         # 核心四件套 ④：统一会话状态机与 LRU 缓存
│   │   └── SessionRuntime.ts   # 单循环互斥与 40 步四道关口推理主循环
│   ├── Bus.ts                  # 强类型总线门面与 O(1) Map 边界校验
│   ├── Serve.js / ServeCore.ts # HTTP 服务入口与信号停机
│   ├── trace/                  # CallSiteResolver 源码定位、Tracer 与两级日志
│   ├── types/                  # Types.ts / BusTypes.ts / SessionTypes.ts
│   ├── utils/                  # RecordUtils / ConfigUtils / PathGuard / BoardAndRoomUtils
│   └── plugins/                # 12 个积木插件（store / session-store / model-runner / bots / workspaces / checklist / decision / scheduler / builtin-tools / aobb / ch_web_api / ch_feishu）
├── web/                        # PC + 手机版（web/mobile/）统一 React 19 前端（@xyflow/react + @tiptap/* + React.lazy）
├── apps/shell/                 # Tauri v2 + Rust 零业务桌面守护壳子（托盘、Job Object、热换版）
├── srcChecks/                  # 离线架构硬门禁（Check_App.ts）+ ProbeHarness + 5 个 TS 全量探针套件
├── srcTools/                   # 纯可执行代码行统计工具（Count_Pure_Code.ts）
├── scripts/                    # 单文件构建（Build_S8_Server.ts）、壳构建、老库升级、零泄露发布扫描
├── ztools/                     # 自定义 ESLint 规则插件（JM001~JM012）与核心骨架审计器
└── docs/                       # 源码导读与架构蓝图文档
```

---

## 🛡️ 安全底线

JimuBots 在架构层而非提示词层强制执行以下 P0 安全规则（详见 [SECURITY.md](./SECURITY.md)）：

- **SEC-01 鉴权隔离**：默认仅绑定 `127.0.0.1`；所有远端请求严格校验真实 Socket IP 与 `Bearer` 令牌，强制防御 `X-Forwarded-For` 伪造，区分管理员 / 成员 / 访客 / 中继节点权限边界。
- **SEC-02 零密钥泄露**：全链路日志、错误响应、审计文档与开源导出脚本内置脱敏及 `Export_Clean_Release.ts` 零泄露扫描。
- **SEC-03 工作区沙箱**：文件、附件与静态资源访问严格校验路径边界与 `realpath`，阻断目录穿越与符号链接逃逸。
- **SEC-04 审批与命令守卫**：命令执行与高危工具受工作区边界与前置关口校验，阻断元字符注入。
- **SEC-05 SSRF 防护**：统一外联校验阻断非法协议、内嵌账密、私网与云元数据地址（`169.254.169.254` 等）。

---

## 🤝 参与贡献与变更记录

- 贡献规范与工程约束（`JM001`~`JM012`、`max-depth <= 3`、函数内双空行分区注释）：请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)
- 版本演进历史：请查看 [CHANGELOG.md](./CHANGELOG.md)
- 安全漏洞披露流程：请查看 [SECURITY.md](./SECURITY.md)

---

<div align="center">
  Built with 🧱 by JimuBots Contributors
</div>
