# Stage 3 演进提案：工具执行、审批闭环与渠道接入（`file-tools / exec / approval / feishu / relay`）

> **历史归档提示**：本文为 Stage 3 早期演进提案（已落地并演进至 `v0.8.107`）；现行最新源码结构请直接参阅 [源码导读与启动链路详解.md](./源码导读与启动链路详解.md)。
> **前置状态**：Stage 2 纯后端核心插件闭环已验收通过（`db` Drizzle ORM + 多库驱动边界、`workspaces` `SEC-03`、`bots` 动态名单 + 重启持久化、`model-pi` `@earendil-works/pi-ai` 离线闭环 + `SEC-02/SEC-05`、`web-api` 纯后端 JSON API + 原子配置重读，零新增未批库、四件套 ≤ 600 行、ESLint 10 + `JM001`–`JM010` 0 error）。

---

## 一、Stage 3 拟落盘的 5 个后端插件轮廓

| 顺序 | 插件路径 | 核心职责 | 原生安全红线挂接 | 依赖预批库 |
| --- | --- | --- | --- | --- |
| 1 | `src/plugins/approval/` | 统一审批工单表（经 `ctx.db` 持久化）、`session/before-tool` 拦门挂起与决议回写 | **`SEC-01`**：全类型决议强制走 `decideApproval(auth, ...)`，严禁 `!verified` 自批 | `drizzle-orm` |
| 2 | `src/plugins/file-tools/` | 向 `ctx.tools` 注册只读/受控文件工具（`read_file`、`list_dir`、`search_files`、`write_file`） | **`SEC-03`**：入口拒 `..`/盘符/绝对路径，全部命中经 `ctx.workspaces.resolvePath` / `filterHits` 逐条 `realpath` 复核 | 无新库 |
| 3 | `src/plugins/exec/` | 向 `ctx.tools` 注册受控命令执行工具，区分「仓根免审自检」与「高危需审批」两轨 | **`SEC-04`**：免审白名单强制走 `validateProjectCheckCommand` 锁死 `realpath(cwd) === 仓根`，禁元字符与 `cd &&` | 无新库 |
| 4 | `src/plugins/feishu/` | 飞书长连接收发消息、卡片事件回调与机器人映射，直连 `ctx.bots.receiveMessage` | **`SEC-02` / `SEC-05`**：密钥全脱敏、远程媒体拉取强制 32MB 上限与 MIME 校验；使用独立测试应用绝不抢占 S7 | `@larksuiteoapi/node-sdk@1.76.0`（`src7` 已预批） |
| 5 | `src/plugins/relay/` | 跨机器人/跨端事件中继与 `@fastify/websocket` 实时流推送（会话进度、审批通知） | **`SEC-01` / `SEC-05`**：WS 握手远端强鉴权，外联回调过统一外链校验器 | `@fastify/websocket@11.3.7`（已安装） |

---

## 二、请老板在工作台拍板的 3 个关键决策

1. **决策 1（工具审批默认策略）**：
   - **方案 A（推荐 · 只读免审 + 写文件/非常规命令一律进 `approval` 挂起）**：兼顾日常排查效率与零误操作风险；项目自检白名单（`npm run lint` / `bun test` 等）在仓根锁死下免审。
   - **方案 B（全工具严格审批）**：连只读文件检索也需人工点击放行，安全性最高但交互偏繁琐。
2. **决策 2（`feishu` 联调方式）**：
   - **方案 A（推荐 · 离线 Mock Event 自动化回归 + 独立测试飞书应用按需手动开启）**：CI/单测永远零外网、零抢占 S7 长连接；人工验证时再填入独立测试应用 `app_id/app_secret`。
   - **方案 B（直接接入独立常驻测试机器人）**：在 `:30186` 启动常驻测试飞书长连接做群聊实测。
3. **决策 3（`model-pi` 真实模型联调与前端启动时机）**：
   - **方案 A（推荐 · Stage 3 保持纯后端，先完成 `approval + file-tools + exec + feishu + relay` 闭环，Stage 4 再统一启动精简管理台前端）**：避免前后端同步改动拉长返工面。
   - **方案 B（Stage 3 并行起最小管理台页面）**：提前给审批决议与配置编辑提供可视化界面。
