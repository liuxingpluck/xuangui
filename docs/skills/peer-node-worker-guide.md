---
name: peer-node-worker-guide
description: JimuBots Hub-and-Spoke 友机节点互联外部 Worker 接入与远程工具操作指南（--worker 接入 + 8 项远程沙箱工具 + 3 目录连续性索引 + 前后台双会话模式）。
---

# Peer-Node 外部 AI Worker 接入与远程操控指南

本文档面向通过 `--worker <workerId>` 接入 Hub 中控端 `http://127.0.0.1:30186` 的**专属外部 AI 对话进程**，规范其消息收发、远程沙箱工具调用、3 目录连续性低 Token 装载以及前后台双会话协作模式。

---

## 一、快速连接：接入 Hub Relay 队列

当老板（Hub 管理端）创建一个好友节点（如 `nodeId: "friend-alpha"`）时，Hub 会默认将其绑定到协同 Worker（默认 `workerId: "peer-friend-alpha"`）。

外部 AI 对话进程通过以下方式连接到自己的专属收件箱：

1. **CLI 接入示例**：
   ```bash
   jimubots-worker --hub http://127.0.0.1:30186 --worker peer-friend-alpha --token <worker_relay_token>
   ```
2. **HTTP 轮询收件箱与原路回信**：
   - 拉取好友发来的新消息：
     ```http
     GET http://127.0.0.1:30186/api/relay/inbox?workerId=peer-friend-alpha&state=pending
     Authorization: Bearer <worker_relay_token>
     ```
     收到的入站消息中，`fromWorker` 为 `"peer:friend-alpha"`，`sessionId` 为 `"ses_peer_friend-alpha"`。
   - 回复该消息（Relay 自动经 `channel/send` 桥接下发 `chat_out` 到好友本地，并落盘 Hub 审计 Markdown）：
     ```http
     POST http://127.0.0.1:30186/api/relay/reply
     Authorization: Bearer <worker_relay_token>
     Content-Type: application/json

     {
       "id": 42,
       "workerId": "peer-friend-alpha",
       "text": "已完成工作区文件检查，结论如下..."
     }
     ```
   - 主动向好友推送补充消息（无需等待入站事件）：
     ```http
     POST http://127.0.0.1:30186/api/peer/nodes/friend-alpha/send
     Authorization: Bearer <worker_relay_token>
     Content-Type: application/json

     {
       "workerId": "peer-friend-alpha",
       "text": "后台任务执行完毕，结果已同步。"
     }
     ```

> **安全边界（SEC-01 角色严格隔离）**：
> `worker_relay` 必须使用通过 `relay.workerTokens[workerId]` 签发的**每节点专属绑定令牌**，仅允许访问所绑定 `node.workerId` 对应友机节点下的 `/send` 与 `/exec`（`/send` 强制使用令牌绑定的 `fromWorker`）。共享 `worker_token` 无权操控任意友机节点；缺节点与不匹配统一返回 `403 SEC-01` 且不泄露期望 `workerId`。

---

## 二、远程调用友机沙箱 8 大工具（`POST /api/peer/nodes/<nodeId>/exec`）

外部 AI 可以通过一条 HTTP `POST` 指令，穿透反向 WebSocket 隧道在好友授权工作区及好友独立隔离作用域内安全执行工具（实际放行工具由 **Hub 授权白名单 ∩ 友机本地 `peer_node_local_policy`** 交集决定，默认仅只读 4 项工具：`list_dir`、`read_file`、`memory_search`、`kb_search`；写文件与 `run_command` 均需双侧显式开启）。

- **请求端点**：`POST http://127.0.0.1:30186/api/peer/nodes/friend-alpha/exec`
- **请求头**：`Authorization: Bearer <per_node_worker_relay_token>`（需绑定到 `peer-friend-alpha`）

### 支持的 8 项受控工具全表

| 工具名 | 参数 Schema（JSON） | 安全边界与隔离说明 |
|---|---|---|
| `list_dir` | `{ "path"?: ".", "maxEntries"?: 200 }` | 严格锁定友机授权工作区根 `realpath`（禁包含数据/配置目录）；跳过 `.git` / `node_modules`、敏感配置文件与越界符号链接 |
| `read_file` | `{ "path": "notes/plan.md", "startLine"?: 1, "endLine"?: 200 }` | 仅读工作区内相对文本文件（上限 2 MiB，输出截断 64 KiB），`O_NOFOLLOW` 防竞态/硬链接，拒读 `config.yaml*`/`.env*`/`id_*`/`*.pem`/`*.key` |
| `write_file` | `{ "path": "notes/out.md", "content": "...", "mode"?: "overwrite" \| "append" }` | 原子写盘（`wx` 临时文件 + rename），拒 `..` 穿越、父目录符号链接逃逸与敏感文件名 |
| `edit_file` | `{ "path": "src/app.ts", "target": "old", "replacement": "new", "replaceAll"?: false }` | 精确文本替换（多处匹配未传 `replaceAll: true` 时返回 409 防误改） |
| `run_command` | `{ "bin": "git", "argv": ["status"], "timeoutMs"?: 15000 }`（或受限 `command`） | 默认禁用；开启后使用 `shell: false` + 严格白名单（`git`/`rg`/`ls`），拒一切 Shell/解释器与链路拼接符，超时/断链自动强杀进程树 |
| `memory_search` | `{ "query": "发布计划", "limit"?: 10, "tags"?: ["release"] }` | 仅检索友机本地 `peer-spoke:<nodeId>` 独立作用域及友机 `memory/*.md`（与 Hub 100% 物理隔离） |
| `memory_save` | `{ "content": "偏好使用 Bun 运行测试", "title"?: "偏好", "tags"?: ["env"] }` | 仅写入友机本地独立作用域 `peer-spoke:<nodeId>`，绝不污染 Hub 主库 |
| `kb_search` | `{ "query": "部署步骤", "limit"?: 10 }` | 仅检索友机本地 `<dataDir>/knowledge/`（支持 `kb_dirs` 局部限定）及 `skills/*.md` 卡片 |

### 调用示例

```http
POST http://127.0.0.1:30186/api/peer/nodes/friend-alpha/exec
Authorization: Bearer <worker_relay_token>
Content-Type: application/json

{
  "workerId": "peer-friend-alpha",
  "tool": "list_dir",
  "args": { "path": "." },
  "timeoutMs": 15000
}
```

每次远程执行都会在 Hub 侧 `<dataDir>/peers/<nodeId>/audit-tools.jsonl` 中追加一条带 SEC-02 参数/输出脱敏的审计记录。

---

## 三、3 目录连续性架构与低 Token 按需加载规范

每个好友节点在 **Hub 端**（`<dataDir>/peers/<nodeId>/`）与 **Spoke 端**（`<dataDir>/peers/spoke/<nodeId>/`）均维护清晰的 3 目录连续性骨架：

```text
<nodeDir>/
├── soul/
│   └── SOUL.md       # 紧凑角色定位、语气风格与边界规范
├── memory/
│   ├── MEMORY.md     # 紧凑滚动索引（仅存标题与索引摘要，严防上下文膨胀）
│   └── *.md          # 专题/每日沉淀记忆（按需经 memory_search 调取）
└── skills/
    ├── SKILLS.md     # 紧凑技能目录
    └── *.md          # 具体步骤操作卡（按需经 kb_search 调取）
```

### AI 上下文装载铁律
1. **启动与换轮仅读紧凑索引**：不要一次性把全部聊天日志或 `memory/*.md` 塞进系统提示词；仅读取顶层索引（`SOUL.md`、`MEMORY.md`、`SKILLS.md`）掌握当前身份、重点索引与可用技能目录。
2. **历史细节按需工具检索**：需要核对过往约定或历史资料时，主动向友机发 `memory_search` 或 `kb_search` 拉取精确片段。

---

## 四、推荐工程实践：前后台双会话（Front / Background Dual-Session）协作模式

为避免耗时操作（如多轮文件检索、命令编译验证）阻塞好友实时聊天体验，外部 Worker 推荐拆分为**前台对话会话**与**后台执行会话**双轨并行：

1. **前台对话会话（Front Session）**：
   - 秒级响应好友的 `chat_in` 日常问答与意图澄清；
   - 仅保留紧凑 3 目录索引 + 最近数轮窗口上下文；
   - 遇到复杂多步任务（例如排查日志、修改代码并跑测试），立即派单给后台会话并先给好友一句明确确认回执。
2. **后台任务会话（Background Session）**：
   - 串联执行多步 `execRemoteTool`（`list_dir` → `read_file` → `edit_file` → `run_command`）；
   - 完成后将精华结果沉淀至友机 `memory_save`（或更新索引摘要），再通过 `POST /api/peer/nodes/<nodeId>/send` 把最终结论清晰推回好友前端。

---

## 五、公网 HTTPS + WebSocket 部署提醒

- **Zero-Exposure**：友机端仅主动出站连接 `wss://hub.example.com/jb-peer/ws`（严格通过 `Authorization: Bearer <peer_token>` 请求头鉴权，禁止 `?token=` 查询串），无需向公网暴露任何入站端口。
- **一次性邀请配置**：`GET /jb-cfg/<code>` 为只读无副作用提示；`POST /jb-cfg/<code>` 带 `Cache-Control: no-store` 消费并独立签发专属 `peer_token`，仅返回纯 `peer_node:` YAML 配置，绝对不包含 Hub 管理令牌、协同令牌或模型供应商密钥。
- **终态熔断与轮换**：Hub 管理员随时可通过控制台或 `POST /api/peer/nodes/<nodeId>/status` 切换为 `paused` 或终态 `revoked`（永久吊销不可恢复），毫秒级切断 WebSocket、中止友机进行中工具并清理队列与未用邀请；支持 `POST /api/peer/nodes/<nodeId>/rotate-token` 轮换连接凭证。
