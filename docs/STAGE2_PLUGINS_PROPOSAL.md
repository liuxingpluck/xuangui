# Stage 2 决策提案：首批核心业务插件（`db / bots / workspaces / web-api`）

> **历史归档提示**：本文为 Stage 2 早期立项提案（已落地并演进至 `v0.8.107`）；现行最新源码结构请直接参阅 [源码导读与启动链路详解.md](./源码导读与启动链路详解.md)。
> **前置状态**：Stage 1 已全部验收通过（Cordis 4 四件套骨架 ≤600 行、ESLint 10 + `JM001`–`JM010` 0 error、Fastify 5 HTTP、`SEC-01`–`SEC-05` 红军对抗单测全绿、`mock-echo` 四关口端到端闭环）。
> **开源库基线（0 新增未批库）**：Stage 2 拟全部复用 `src7` 已获老板预批的成熟库——`drizzle-orm@0.45.3`、`@earendil-works/pi-ai@1.4.0`、`@fastify/websocket@11.3.7`、`cordis@4.0.0-rc.12`、`fastify@5.12.7`、`yaml@2.9.1`，**无需引入任何清单外新库**。

---

## 一、Stage 2 首批 4 个核心插件轮廓
1. **`src/plugins/db/`（持久化底座，严格贯彻老板 #710 数据库铁律）**：
   - 全部读写一律通过 `drizzle-orm` 执行，严禁业务插件散写 SQLite 专属裸 SQL。
   - 默认连接落盘于独立数据目录 `jimubotsData/data/jimubots.db`（SQLite）。
   - **驱动与 Schema 边界隔离**：建连、WAL、方言类型映射与迁移执行器严格封在 `src/plugins/db/drivers/` 内，对外仅暴露统一 Drizzle `db` 服务与标准表 Schema（`sessions`、`messages`、`approvals`、`audit_logs`），为将来平滑扩展 MySQL 留出零重构接口。
2. **`src/plugins/model-pi/`（真实大模型接入）**：
   - 使用预批的 `@earendil-works/pi-ai@1.4.0`，在 `session/before-model` 关口按配置路由真实大模型请求；所有上游 `base_url` 与拉取模型列表强制经过 `SEC-02`（改地址禁复用旧 Key）与 `SEC-05`（外链校验器）。
3. **`src/plugins/workspaces/`（安全工作区与只读/受控文件工具）**：
   - 向 `ctx.tools` 注册受控文件工具，每次路径解析与搜索命中逐条经过 `SEC-03`（`resolveSafeWorkspacePath` / `filterSafeSearchHits`）；项目自检命令强制经过 `SEC-04`（`validateProjectCheckCommand`）。
4. **`src/plugins/bots/` + `src/plugins/web-api/`（机器人编排与管理台 API）**：
   - 复用 Fastify 5 提供会话列表、发消息、审批决议（强制 `SEC-01` `decideApproval`）、脱敏配置读写（强制 `SEC-02` `maskSecretKeys` + `assertConfigWriteAllowed`）及 WebSocket 实时事件推送（`@fastify/websocket`）。

---

## 二、请老板拍板的 3 个选择题

### 决策 1：SQLite 运行时驱动选型（在 `src/plugins/db/drivers/` 内部封装）
- **方案 A（推荐 · Node 22+ 原生 `node:sqlite` / Bun `bun:sqlite` 双适配 + `drizzle-orm`）**：零额外原生 C++ 编包依赖（避免 Windows/Linux 跨平台 `better-sqlite3` 编译灾难），保持 0 新增未批库，配合 Drizzle 抽象将来直接加 MySQL 驱动。
- **方案 B（仅绑定 `bun:sqlite` + `drizzle-orm/bun-sqlite`）**：与 `src7` 保持一致、性能极高，但测试与运行强依赖 Bun 运行时。

### 决策 2：Stage 2 的 `web-api` 与机器人渠道优先级
- **方案 A（推荐 · 先打通 `db + workspaces + web-api + model-pi` 无头后端闭环）**：先在 `:30186` 跑通「持久会话 + 真实模型对话 + 安全文件工具 + 审批 API」，Stage 3 再接飞书长连接与前端 UI，杜绝多线并行引入回归。
- **方案 B（Stage 2 同步接飞书测试机器人）**：在方案 A 基础上直接引入预批 `@larksuiteoapi/node-sdk@1.76.0`，用独立测试应用连 `:30186`（绝不碰 S7 生产密钥）。

### 决策 3：配置热更新策略
- **方案 A（推荐 · 显式 API 校验写入 + 原子替换 + 内存快照刷新）**：所有配置改动走 `SEC-02` 校验接口，先验 YAML 与安全规则再原子落盘，避免文件监听器抖动。
- **方案 B（沿用 `fs.watch` 目录监听自动热重载）**：手改磁盘 `config.yaml` 500ms 后自动生效，但需额外防抖与错误回滚处理。
