# JimuBots（积木Bot）v0.8 架构白皮书：多视角平齐编排与上下文轨迹体系

> **版本导航提示**：本文记录 v0.8 早期架构白皮书与红军审视决策脉络；如需对照当前 `v0.8.107` 全量 TypeScript 真实目录与源码路径，请以 [源码导读与启动链路详解.md](./源码导读与启动链路详解.md) 为准。
> **定位**：面向老板与工程团队的大白话架构蓝图。不改业务源码，基于当前四件套骨架（`Main / Resources / Sessions / Tools + Server`）与对 **DSH（`deepseek-harness`）**、**Hermes（`hermes-agent-main`）**、**`jmbots/src7`** 的实码调研，给出 v0.8 演进的完整图形化方案与落地路线。
>
> **配套交互图谱**：打开 [`architecture-map.html`](./architecture-map.html)（零外部依赖，离线双击即可浏览与点击高亮关联）。

---

## 一、七张架构图总览（点击即看）

| 序号 | 图谱名称 | 解决的核心问题 | 输出文件 |
| --- | --- | --- | --- |
| **图 1** | 四大平齐可组合核心域 + 多对多关系网 | 打破“所有东西塞进大管家 Bot 单棵树”的死板结构；记忆口按 `#783` 统一单对象入参 + 显式 `docId`（V2 已进一步收敛为 `2 实体 + 1 轻资产`） | [`arch-01-four-domains.png`](./arch-01-four-domains.png) |
| **图 2** | 渠道单点路由 + 同 `Session` 实体前后台（`≤ medium` 秒回 & 默认 ≤100 条 + 按需翻历史） | 真实渠道经 `channel/after-receive` 单点路由进统一 `Session` 实体；前台硬限 `≤ medium` 秒回「收到，正在分析…」结束，**默认最多携最近 100 条消息**（提供 `read_session_history` 按需翻更早历史），带最近消息与建议派后台蜂群；Relay 仅在右侧消费回信 | [`arch-02-channels-and-sessions.png`](./arch-02-channels-and-sessions.png) |
| **图 3** | 全量事件 & 关键变量快照面板（`src7 journal` + 教程页）+ MD5 缓存 | 经 `internal/dispatch` + `trace` + `seq` 全量收录内外部事件（支持全部/仅变量切换、完整快照与相邻步 Diff、`SEC-02` 脱敏），结合第 1 轮冻前缀 / 第 N 轮 MD5 去重 | [`arch-03-context-trace-md5.png`](./arch-03-context-trace-md5.png) |
| **图 4** | 最小内核 + 各模块黑盒 vs 对外极简事件 / 单对象契约总表 | 守住 ≤600 行四件套极简内核，统一对外/多参函数走单对象入参 + 显式 `docId`（单参纯工具直传），右侧 `seq` 快照旁听永不拦路 | [`arch-04-minimal-events-matrix.png`](./arch-04-minimal-events-matrix.png) |
| **🔥 图 5** | **红军独立批判 · V2 极简重构对照与上线护栏** | 汇总两路独立红军（`pro`）批判与 `#781~#789` 定稿：6 刀砍掉 70% 复杂度 + 2 处源码补洞 + 5 条 P0 护栏（含蜂群四件套）+ 3 期路线 | [`arch-05-redteam-v2-simplified.png`](./arch-05-redteam-v2-simplified.png) |
| **图 6** | **JimuBots v0.8 全插件用途与依赖拓扑图（大白话版）** | 分 5 组看清全平台 16 个插件各自干嘛用、当前上线状态与 `inject` 依赖方向，重点讲透 **`programs` 外部伴生程序大管家** | [`arch-06-plugins-catalog.png`](./arch-06-plugins-catalog.png) |
| **图 7** | **`SEC-01 ~ SEC-05` 五道原生安全铁律攻防图解（大白话版）** | 用「❌ 真实攻击/误操作 → 🛡️ 铁律文件与拦法 → ✅ 拦住后果」三栏，10 秒看懂从底座焊死的五道 P0 安全红线 | [`arch-07-security-sec01-sec05.png`](./arch-07-security-sec01-sec05.png) |

---

## 二、先摸底：JimuBots 当前已落盘的坚实底座

截至当前仓库状态（`source/jimubots/`），v0.8 的底层工程地基已经非常干净扎实：
1. **极简四件套骨架（`src/`）**：[`Main.ts`](../src/Main.ts)、[`Resources.ts`](../src/Resources.ts)、[`Sessions.ts`](../src/Sessions.ts)、[`Tools.ts`](../src/Tools.ts) 外加 Fastify 5 [`Server.ts`](../src/Server.ts)，基于 **Cordis 4** 容器运行（四关口 `session/before-model`、`session/after-model`、`session/before-tool`、`session/after-tool` + 两条通知 `session/new-message`、`session/change`），且受 `JM010` 硬规则锁死去注释纯代码 ≤ 600 行、严禁反向导入插件。
2. **原生 5 项 P0 安全铁律（`SEC-01`~`SEC-05`）**：防自审批 RCE、配置写鉴权与防密钥劫持、文件 `realpath` 防目录穿越、仓根命令白名单防注入、外联拉取防 SSRF（32MB 上限 + MIME 校验）。
3. **数据库铁律（`#762`）**：全量走 `drizzle-orm` 多方言边界（默认 SQLite，预留 MySQL），以 `schema_version` 表为唯一结构真相源，启动版本号不匹配立即 Fail-Fast 退出并引导运行离线 `db-migrate`，绝不在启动期做在线暗改。
4. **已就绪核心插件与工作台原型**：`db`、`workspaces`、`bots`、`model-pi`、`web-api`、`programs`、`mock-echo`，以及独立的积木 AI 工作台 [`apps/workbench/`](../apps/workbench/server/TaskStore.ts)（已具备任务状态流转、409 占坑防撞锁 `lockTags`、四象限、多标签与待拍板计时）。

---

## 三、DSH / Hermes / src7 实代码深度调研实证

### 调研问题 1：DSH 上下文组装轨迹（Context Trace / Trajectory）是怎么做的？

通过逐行检索 `source/deepseek-harness/` 真实代码，DSH 的做法非常清晰，核心分为 **「组装拆槽 + 来源留痕 + 前端投影」** 三步：

1. **组装拆槽（`packages/core/system-prompt/src/index.ts`）**：
   - `SystemPrompt` 通过 `system-prompt/assemble` 瀑布流收集 `PromptAssembly { sections, contexts, tools, variables }`。
   - 刻意把 **静态文本段（`sections`）** 与 **动态运行时上下文（`contexts`）** 分开。源码注释明确写明：`Process-specific paths and endpoints stay out of the cached system prompt.`
   - `renderContextSections(assembly)` 会把每个动态段落保留为带来源名字的数组 `ContextSnapshotSection[] = { name, text }[]`，注释明确写明是为了让展示层“无需从大段文字里反拆文本，直接知道每一块是谁贡献的”。
2. **持久来源归因（`MessageSourceMap`）**：
   - 每一条塞进会话的上下文都带有结构化 `source` 元数据，不会混成一团无头文本：
     - `runtime-context`（`packages/core/agent-loop/src/runtime-context.ts`）：记录 `form: 'snapshot'` 与 `sections`；
     - `agent-instructions`（`packages/context/agent-instructions/src/state.ts`）：记录 `form: 'instructions'` 与 `changes: [{ action, scope, path, digest }]`；
     - `skill-catalog` / `skill-invocation`（`packages/skill/tool-skill/src/index.ts`）：记录 `form: 'catalog' | 'instructions'` 与目录条目。
3. **前端轨迹视图呈现（`packages/client/ui-trajectory/` 与 `ui-conversation/`）**：
   - `trajectory-message-definitions.ts` 与 `trajectory-event-projection.ts` 把会话事件投影为独立 **Trajectory 事件表**，用 `contextProducer()` 明确标出每条上下文是 `inject`（主动注入）还是 `recall`（召回），并直接拿 `changes[].path` 或 `references[].label` 当标题。
   - `trajectory-request-header-definition.ts` 与 `request-inspection.ts` 记录每次发请求前的 `system` 与 `tools` 快照，支持直接查看前后两轮提示词 **Diff 对比**、Token 明细（`input` / `cacheRead` / `cacheWrite`）与首字延迟（TTFT）。
   - `ui-conversation/src/client/skeleton/ContextMeter.tsx` 在输入框下方用三色条实时展示 System / Tools / Messages 的窗口占比。

### 调研问题 2：DSH / Hermes 是怎么做多轮去重、增量注入与提示词缓存的？

老板猜得**非常准**：“每次都会触发拼装钩子，第 1 轮拼完后，第 2 轮以后用快速哈希校验，没变就不重拼！” 我们在三个仓里找到了完整的技术链路：

1. **DSH 的「哈希指纹比对 + 仅变更增量注入」**：
   - **`dsh-agent-instructions/src/digest.ts` & `state.ts`**：对工作区 `AGENTS.md` / `CLAUDE.md` 计算 `SHA-1` 内容指纹（`instructionContentSha1`）和去首尾空白指纹（`trimmedInstructionDigest`），并在 `WeakMap<Session, Map<string, InstructionVersionState>>` 里缓存每个文件的版本与哈希。每次 `agent/pre-step` 先比对文件元信息和哈希：**没变则零磁盘读取、零注入**；只有文件新增、修改或删除时，才在当前步骤尾部注入一条增量 `<system-reminder>`（`set` / `replace` / `remove`）。
   - **`dsh-tool-skill/src/index.ts`（第 347 行 `digestCatalogEntries`）**：对所有可见技能的 `(name, description)` + `incomplete` 算 `SHA-256`，与会话历史上最近一条可见 `skill-catalog` 的 `visibleDigest` 比对——指纹一致就直接跳过，绝不重复发送技能目录。
   - **`dsh-agent-loop/src/runtime-context.ts`（第 119 行 `RuntimeContextProjection`）**：内存记住上一次注入的快照内容 `retained: { seq, text }`，只有内容确实变了才向对话追加一条新快照。
2. **Hermes 的「三层前缀冻结 + 稳定边界标记」**：
   - **`hermes-agent-main/agent/system_prompt.py`（`build_system_prompt_parts`）**：严格按三层拼装：**`stable`**（`SOUL.md` 身份 + 核心指引 + 工具使用规范）→ **`context`**（项目上下文文件 + 工作区快照）→ **`volatile`**（Skills 索引 + `MEMORY.md` + `USER.md` + 仅精确到天的日期）。整个会话期间只在开场构建并冻结一次（`_cached_system_prompt`），除非发生上下文压缩（`invalidate_system_prompt`），否则绝不中途改写系统提示词。
   - **`agent/prompt_caching.py` & `prompt_cache_boundary.py`**：使用 `register_stable_prefix` 标记静态脚手架边界，打上 `cache_control: ephemeral` 断点，保证变动尾部（volatile tail）不污染前缀缓存。
   - **`agent/subdirectory_hints.py` & `context_compressor.py`**：分别用 `SHA-256` 去重目录提示、用 `hashlib.md5(...)[:12]` 在压缩时识别并折叠重复的工具输出。
3. **`jmbots/src7` 血泪实测数据（`jmbots/docs/07_上下文缓存与压缩设计_20261104.md`）**：
   - 实测发现：如果把精确到秒的时间戳（如 `2026-11-04 23:24:18`）和检索结果放进系统提示词头部，哪怕只有最后几个字变了，后面几十万 Token 的对话历史也会全部对不上缓存，导致 **Prompt Cache 命中率仅 0%~2%**；
   - 把动态时间戳与按任务搜出的相关文件挪到最后一条消息、并按工具名排序固定后，**第 2 步缓存命中率直接飙升到 96%**！

### 给 JimuBots v0.8 的最优设计：「前缀冻结 + 段落级 MD5 指纹比对 + 尾部增量」

这里必须讲透一个常见误区：**大模型 API 是无状态的，每一轮请求都必须把系统提示词和历史消息传给模型服务商；所谓“第 2 轮以后不用再拼”，不是把系统提示词从请求里删掉（删了模型就失忆了），而是——**

1. **第 1 轮（冷启动建档）**：在 `session/before-model` 读取 Bot 的 `SOUL.md`、`USER.md`、`SKILLS.md` 与按字母固定排序的 `Tools`，拼成不可变的 **稳定系统前缀（System Prefix）**，用 `crypto.createHash('md5')` 算出每段 8~12 位短指纹（耗时 `< 0.05ms`），连同历史片段指纹一起存入 `session.row.meta.promptFingerprints`。
2. **第 2~N 轮（MD5 秒级校验 · 三路分流）**：
   - **情况 A · MD5 一致（95% 轮次）**：跳过磁盘重读与字符串重拼，**原封不动复用已冻结的 `System Prefix` 字节**，直接命中模型商服务端 **85% ~ 96% KV Prompt Cache**（右侧轨迹面板标记 `⏭️ MD5未变 · 跳过重拼`）。
   - **情况 B · 基因/技能文件被改了（MD5 变化）**：**绝不回去改第 1 轮冻结的头部 Prefix**（避免击穿前面几万 Token 的缓存），而是像 DSH `agent-instructions` 一样，把变动内容包成一条 `<context-delta>` 追加在最新消息尾部（右侧轨迹面板标记 `🔄 指纹变更 · 尾部增量发Diff`）。只有等到触发 70% 压缩重整时，才顺手刷新头部基线。
   - **情况 C · 动态任务与记忆召回**：`Task` 任务卡与 `memory.search()` 捞出的条目，先用内容哈希对比本会话“已注入指纹集合”，**已注过的跳过不重塞**，仅把新命中的条目与精确时间戳追加在最末尾（标记 `🆕 首次注入` / `➕ 动态召回追加`）。

---

## 四、老板 `#773` 八大架构概念落地设计（全大白话）

### 1. 四大平齐可组合核心域（非树状从属，自由切换视角）

| 核心域 | 视觉色 | 定位（大白话） | 它管什么 & 对外看什么 |
| --- | --- | --- | --- |
| **Bot（机器人域）** | 霓虹蓝 `#38bdf8` | 干活入口与灵魂 | 自带 `SOUL.md`（性格灵魂）、`USER.md`（老板偏好）、`SKILLS.md`（成长技能）；反查自己往哪些项目添了对话、认领了哪些任务 |
| **Workspace / Project（项目域）** | 翡翠绿 `#34d399` | 底层会话容器 | `workspace = 项目`（不拆两层），管安全目录边界（`SEC-03/04`）和名下 `Sessions`；支持任意 **`turnNodeId` 节点分叉（Session Fork）** 新建会话（记录 `originSessionId + forkFromNodeId`）；对外暴露 `project.listSessions({ projectId })` |
| **Task / Workbench（任务域）** | 琥珀金 `#fbbf24` | 人设清单 + AI 巡检 | 收编入主库唯一 `tasks` 表，区分 `executor: human \| bot` 与 `human_only` 防越权；支持多标签 + 多项目关联与 409 占坑互斥锁；手机工作台一句话直达认领（`taskId` 对 Session 可为空） |
| **Knowledge & Memory（知识域）** | 紫罗兰 `#a78bfa` | VGR 图谱记忆底座 | 黑盒内部对接 **VGR（Vector-Graph-RAG，预留端口 `:30188`）**，原生具备**实体消除歧义 + 多跳图谱推理**（无 VGR 轻模式平滑退化为 SQLite FTS5）；对外统一 **3 个单对象口 + 显式 `docId`**：`memory.put({ docId?, content, tags, scope, meta })`、`memory.search({ query, tags?, scope?, hops?, limit? })`、`memory.invalidate({ docId, reason })` |

**关键关系模型（多对多图谱，而不是树）**：
- `Bot ↔ Project`（N:M）：一个 Bot 可以参与多个项目；一个项目下的一条会话也可依次经手多个 Bot（`session.botTrace: string[]`）。
- `Task ↔ Tag ↔ Project`（N:M）：一个底层任务或知识条目可以挂多个 `#标签`，同时被多个项目视图共享展示，底层永远只存一份。
- **视角切换的本质**：工作台切到 Bot / Project / Task / Memory 哪个页签，只是用不同的索引维度投影同一张关系网，数据零重复。

### 2. 极简渠道 4 事件总线 + 外部 AI 接入（Remote Agent A / Remote Agent B）

各渠道（飞书长连接、HTTP/网页、手机工作台、Relay 接力地址）内部怎么收发、重连、去重、撤回占位，**全封死在各自黑盒里**，对外只统一说 4 句人话（4 个标准事件）：
1. `channel/before-receive`（`serial` 拦门关口）：进门前预留改写/鉴权/指令路由口。
2. `channel/received`（`emit` 广播）：喊一声「来新消息了，谁来认领？」→ 内部 Bot、工作台巡检、外部 AI 平等监听接单。
3. `channel/send`（`serial` 请求发出）：不管谁干完活，要回话/发进度卡片统一发这个事件。
4. `channel/sent`（`emit` 回执通知）：渠道发完后报个信，触发日志归档或撤回占位消息。

**外部 AI 平等接入流**：Remote Agent A / Remote Agent B 不需要进主进程，只需三步连成一体：
1. 订阅 `channel/received` 或通过 **Relay 接力地址** 领单；
2. 调 `memory.search()` 读取公共记忆和前任 Bot 的结论；
3. 干完活调 `memory.put()` 写回沉淀，并把结果发回 `channel/send`（或 `POST /api/relay/reply`）原路送回老板界面。

### 3. 前台会话 vs 后台隐匿会话（Foreground / Background）

- **前台会话（`kind: 'front'`）**：直面老板，追求秒回与流式进度可见；遇到耗时编译、全库扫描、定时任务巡检时，自动派发到后台隐匿会话，前台只收里程碑卡片。
- **后台隐匿会话（`kind: 'background'`）**：静默在幕后跑重活或 AI 巡检任务清单，不往老板聊天框刷屏；成果写进 Task 时间线或 `memory.put()`。
- **账号权限分界**：**单账号模式**下，不同 Bot 之间可协同读写同一个会话、项目文件与记忆库；**多账号模式**下才按 `accountId` 做工作区路径、任务清单与记忆访问隔离。

### 4. 单会话右侧「上下文组装轨迹面板」插件设计

- **界面形态**：主聊天窗保持极简对话流；右侧可折叠展开「**本轮提示词组装轨迹（Context Trace）**」抽屉（借鉴 DSH `ui-trajectory`）。
- **展示维度**：按入模真实顺序分组列出「🔒 稳定前缀区」与「⚡ 尾部增量区」，每行清晰标注：
  - 来源名称（如 `SOUL.md`、`USER.md`、`SKILLS.md`、`Task #T-082`、`memory.search`）；
  - 体积与估算 Token（如 `1.2 KB · ~420 tok`）；
  - 指纹状态徽章（`🆕 首次注入` / `⏭️ MD5未变跳过` / `🔄 变更增量发Diff` / `➕ 动态召回追加`）；
  - 底部进度条展示 KV Cache 命中率（如 `94.2%`），点击任意条目可展开原文与上轮 Diff。
- **零入侵实现**：作为一个独立 Cordis 旁路观测插件（类似 `src7/utils/Trace.ts`），仅只读旁听 `session/before-model` 与 `session/after-model` 写入轻量轨迹记录表，即使禁用或卸载也绝不影响主循环运行。

---

## 五、极简事件与对外契约总表

| 模块 | 内部黑盒（对外彻底隐藏） | 对外暴露的极简事件 / 接口 |
| --- | --- | --- |
| **极简内核** (`Main/Resources/Sessions/Tools/Server`) | Cordis 装配、YAML 校验、LRU 会话缓存、Fastify 路由、P0 安全守卫 | `ready` · `config/reloaded` · `session/before-model` · `after-model` · `before-tool` · `after-tool` · `new-message` · `change` |
| **审批与决策预审闸门** (`approval / decision`) | **低思考 `decision` 模型做风险分级与预审评分**（低危建议放行 / 中高危标红）；高危仍受 **`SEC-01` 强制人工核验** | `before-tool` 硬拦截 + 人工审批闭环（严守 `boss_admin` 禁 `worker_relay` 自批） |
| **渠道域** (`channels`: 飞书 / HTTP) | 长连接保活、消息去重、卡片验签、撤回占位、32MB 媒体校验 | `channel/before-receive` · `channel/received` · `channel/send` · `channel/sent` |
| **机器人与统一会话域** (`bots` + `Session`) | `SOUL/USER/SKILLS` 解析、MD5 对比缓存、每轮生成 `turnNodeId`、蜂群互斥锁与限深 | `bots.receiveMessage({ ... })` · `sessions.fork({ origin, nodeId })` · `bots.listByProject({ id })` |
| **项目/工作区域** (`workspaces`) | 物理目录映射、软链接防御 (`SEC-03`)、命令白名单 (`SEC-04`) | `project.listSessions({ id })` · `workspaces.resolvePath(p)`（单参纯工具直传） |
| **任务域** (`tasks` 单表) | `executor: human \| bot`、409 占坑锁、`human_only` 护栏、零 Token 巡检过滤 | `task.create({ ... })` · `task.claim({ taskId, ... })` · `task.list({ tag?, proj? })` · `task/dispatched/completed` |
| **知识与记忆域** (`knowledge / memory`) | **VGR 引擎 (`:30188` 实体消歧 + 多跳推理)**，无 VGR 轻模式退化 SQLite FTS5、`scope` 隔离、指纹防重 | `memory.put({ docId?, content, tags, scope, meta })` · `memory.search({ query, tags?, scope?, hops?, limit? })` · `memory.invalidate({ docId, reason })` |
| **外部 AI 消费端** (`relay`: 多节点协同) | 收件箱表、`worker_relay` 令、心跳租约 TTL、`maxHops=1` 防循环、独立入口 Bot 独占切接 v0.8（严禁介入 `before-receive`） | `GET /api/relay/inbox` · `POST /api/relay/reply` · `relay.peerSend({ from, to, text, taskId?, originSessionId?, forkFromNodeId?, hopCount })` · 共用 `tasks` 唤醒 & `VGR` 记忆 |
| **全量快照观测** (`journal/trace`) | `internal/dispatch` + `trace` + 全局 `seq`、`context_blobs` 去重降容 95%、`SEC-02` 脱敏 | 旁听全量内外部事件 + `GET /api/sessions/:id/context-trace`（全部事件 / 仅变量变化切换 + 相邻步 Diff） |
| **桌面壳热更新换版** (`apps/shell`) | 独立端口段 `30185~30189`、`updates/` 新包落盘、`:30189` 试跑隔离、失败自动秒回滚 | `GET http://127.0.0.1:30189/api/health` → 探活通过停旧切新（`:30186`），失败零中断兜底 |

---

## 六、v0.8 分步演进路线图（严守现有工程红线）

1. **Step 1 · 渠道 4 事件与前后台会话底座**：把现有 `bots.receiveMessage` 接进 `channel/before-receive → channel/received → channel/send → channel/sent` 极简总线；`SessionRow.kind` 正式支持 `'front' | 'background'` 与 `botTrace[]` 接力数组，并补齐 `project.listSessions()` 查询口。
2. **Step 2 · 记忆双接口与多标签任务联动**：将现有 `memory` 与工作台 `TaskStore` 经 Drizzle `schema_version` 规范化接入统一 Tag 关联表；对外固化 `memory.put()` / `memory.search()` 两接口，让手机工作台一句话派单直连后台 Bot 认领。
3. **Step 3 · MD5 指纹去重与右侧轨迹面板**：在 `bots` + `model-pi` 间挂载轻量的 `context-trace` 插件，实现 `SOUL.md / USER.md / SKILLS.md` 第 1 轮建档冻结 + 第 N 轮 MD5 快检增量注入，并在 Web 聊天页右侧上线「本轮提示词组装轨迹」抽屉，实时显示 `cacheRead` 命中率与各段来源。
4. **Step 4 · Relay 外部 AI 平等入网**：开放标准 Relay 收发与 `memory.put/search` 凭证鉴权（严守 `SEC-01/02/05`），让 Remote Agent A、Remote Agent B 无需定制硬编码即可在多 Bot 接力网中领单交卷。

---

## 七、#777 ~ #789 老板最终定稿：节点分叉、`≤ medium` 秒回、全量 `seq` 快照、VGR 记忆、热更新与双审批闸门

结合对 `jmbots/src7/plugins/bots/FrontDesk.ts`、`Dispatch.ts`、`jmbots/src7/plugins/journal/index.ts` 及 `apps/shell/src-tauri/src/supervisor.rs` 的基因对齐与老板连续拍板，v0.8 架构已钉死以下 8 条核心铁律（同步落入图 1~图 5）：

1. **渠道单点路由与 `Relay` 消费端隔离（`#777` + `#779`）**：
   - 第 1 列真实用户渠道仅留 **飞书** 与 **Web / 手机工作台**，经 `channel/before-receive` 后由 **`channel/after-receive`** **默认单点路由给 1 个配置好的入口 Bot**（可扩展 N 个，非广播抢答），**严禁画任何线从渠道直连后台**。
   - **`Relay` 远程 Bot 适配器彻底移到第 4 列消费端**：`channel/after-receive` 单点命中远程 Bot → 进程内 `relay` 插件写入 `/api/relay/inbox` → 外部 Remote Agent A / Remote Agent B 拉单干活并调记忆接口 → `POST /api/relay/reply` → 进程内 `relay` 插件调用 `async channel/send` 原路回传，**绝不连向 `channel/before-receive`**。
2. **统一 `Session` 实体与「默认最近 ≤100 条 + `≤ medium` 秒回 + 按需翻历史」机制（`#781` + `#782` + `#801`，对齐 `src7/plugins/bots/FrontDesk.ts`）**：
   - **同一种实体**：前台（`kind: 'front'`）与后台（`kind: 'background'`）本质上就是**同一种 `Session` 实体**，仅 `kind` 类型不同，并携带轻归属字段 `botId`、`workspace`（`=项目`，不拆两层）、可选 `taskId?`（**可为空，不强绑任务**）。
   - **前台会话（`kind: 'front'`）**：**默认最多携带最近 100 条消息**（图中「10 条」仅为示例场景），**无论背后挂什么模型，思考强度硬限 `≤ medium`（保秒回）** → 可轻搜记忆或按需翻查历史 → 立刻回复老板 **「收到，正在分析，跑完通知你」** 即结束本轮，前台默认保持轻量窗口；无论从 Bot / Workspace / Task 哪个视角发起，均自带「开后台子会话」能力。
   - **后台子会话（`kind: 'background'`，1..N 蜂群）**：派生时传入 **最近上下文（默认 ≤100 条）+ 前台建议**，并**提供 `read_session_history({ sessionId?, query?, beforeIndex?, limit? })` 工具让 AI 按需翻查更早历史**；解锁高思考强度，深入调工具、深搜记忆、按需绑定 `workspace` & `tags` 跑重活，跑完交回前台/通知老板。定时巡检由内部定时器直起 `background` 会话，不污染前台聊天流。
3. **彻底废除「同会话接力」，改为「任意轮次节点分叉（Session Fork）」（`#784`）**：
   - 每轮会话完结生成一个可寻址节点 ID（**`turnNodeId`**）。
   - 无论同 Bot 还是跨 Bot B 拿到源会话 `sessionId`，均可挑选任意历史 `turnNodeId` 节点分叉出**全新 `sessionId`**，必记 **`originSessionId`（源会话）+ `forkFromNodeId`（分叉点）**（而非只记父会话），彻底保证原会话不受干扰、前缀 KV Cache 零击穿、工具白名单不越权。
4. **右侧升级为「全量事件 & 关键变量快照面板」（`#780` + `#781`，对齐 `src7/plugins/journal/index.ts`）**：
   - 借鉴 `src7 journal` + 旧教程页：通过 `internal/dispatch` + `trace` + 源头全局递增 **`seq`**，**全量收录从头到尾所有内外部事件（一个不落）**，不再靠易漂移的时间戳排序。
   - 面板支持 **「全部事件（一个不落）/ 仅关键变量变化」** 一键切换；点开任意 `seq` 可查看**完整快照**（底层走 `context_blobs` 哈希去重省 95% 存储）与**相邻步骤 Diff**；所有出站/渲染数据强制过 **`SEC-02` 脱敏**，且旁听异常**永不拦主循环正事**。
5. **记忆黑盒接入 VGR（`:30188`）+ 单对象 `docId` 契约（`#783` + `#784`）**：
   - **VGR 黑盒引擎**：`Memory` 内部黑盒明确对接 **VGR（Vector-Graph-RAG，预留端口 `:30188`）**，原生具备 **实体消除歧义 + 多跳图谱推理（`hops`）** 能力；无 VGR 轻模式可平滑退化为 `SQLite FTS5`。
   - **跨模块单对象入参 + 显式 `docId`**：对外暴露 / 跨模块 / 多参函数统一采用**单对象入参**（单参纯工具函数如 `workspaces.resolvePath(p)` 可直传）。记忆三接口为：
     - `memory.put({ docId?, content, tags, scope, meta })`（不传 `docId` 自动新建并返回 `docId`；传入则原地更新）；
     - `memory.search({ query, tags?, scope?, hops?, limit? })`（支持 VGR 多跳推理，每条命中返回均带 `docId`）；
     - `memory.invalidate({ docId, reason })`（按 `docId` 标记作废/替代）。
   - 其他跨模块业务口同步统一：`bots.receiveMessage({ ... })`、`sessions.fork({ origin, nodeId })`、`bots.listByProject({ projectId })`、`project.listSessions({ id })`、`task.create({ ... })`、`task.claim({ taskId, ... })`、`task.list({ tag?, projectId? })`、`relay.peerSend({ ... })`。
6. **多外部中控（Remote Agent A ⇄ Remote Agent B）三路协同机制（`#785`）**：
   - 迁入 v0.8 后，第 4 列 `Relay 远程 Bot 适配器` 与 `Task & Memory 共享底座` 之间打通**三路协同闭环**：
     1. **任务板单向唤醒（主通道）**：双方读写主库唯一 `tasks` 表 + `409 lockTags` 互斥锁，交接或完结时主服务往对方 `/api/relay/inbox` 投单向唤醒（硬锁 **`maxHops = 1`** 彻底杜绝互 `@` 死循环）；
     2. **点对点传棒 + 节点 Fork**：支持通过单对象接口 **`relay.peerSend({ from, to, text, taskId?, originSessionId?, forkFromNodeId?, hopCount })`** 把特定会话 `turnNodeId` 节点直接交给对方分叉续审；
     3. **共享 VGR 记忆底座 + 入口隔离**：双方通过 `memory.put / search / invalidate` 同库实时互通；支持配置独立飞书入口 Bot 独占切接 v0.8，与旧实例 **零抢连、互不干扰**。
7. **v0.8 桌面壳安全热更新换版闭环（`#788`，借鉴 `src7` + `apps/shell/supervisor.rs`）**：
   - 利用桌面壳预留端口段 `30185~30189`：`新构建落入 updates/ → 壳子先在 :30189 试跑探活 /api/health → 通过后停旧切新至 :30186；若探活超时或报错则自动回滚，现役旧进程全程零中断`（见图 4 底部 [`arch-04-minimal-events-matrix.png`](./arch-04-minimal-events-matrix.png)）。
8. **审批闸门（`approval SEC-01`）+ 低思考决策审核模型（`decision` 风险预审评分）（`#789`）**：
   - **前审后守双防线**：高危工具执行前先由 **低思考 `decision` 模型** 进行快速风险分级与预审评分（低危建议放行、中高危标红提炼风险点）；但 **所有高危动作仍强制受 `approval`（`SEC-01`）人工核验与 `boss_admin` 令牌死守**，绝不允许低思考模型或 `worker_relay` 越权自批（见图 4 中心下方 [`arch-04-minimal-events-matrix.png`](./arch-04-minimal-events-matrix.png) 与图 5 底部 [`arch-05-redteam-v2-simplified.png`](./arch-05-redteam-v2-simplified.png)）。

---

## 八、独立红军审视与 V2 极简重构拍板单

两路独立红军（`pro`）对 V1 设计与现役 `src/`、`apps/` 源码进行了逐行硬核批判，一致指出 V1「过度顺从全量概念、联表过重、裸切破坏 KV Cache、30184 工作台存在双账本裂痕」。以下为最终收敛的 **V2 极简重构拍板单**（配套大图见 [`arch-05-redteam-v2-simplified.png`](./arch-05-redteam-v2-simplified.png) 与 `architecture-map.html` 顶栏高亮 **Tab 5**）：

### 8.1 六刀狠砍：V1 过度顺从版 ❌ → V2 红军极简重构版 ✅

| 手术刀 | V1 过度顺从版（❌ 踩坑点） | V2 红军极简重构版（✅ 拍板做法） |
| --- | --- | --- |
| **刀 1 · 域模型瘦身** | 4 大平齐域（`Bot/Workspace/Task/Memory`）互查，平白长出 4~5 张 N:M 联表与 70% 交叉接口 | 砍为 **「2 实体（统一 `Session` + `Task`）+ 1 轻资产（`Memory`）」**：前/后台本质同一 `Session`（`kind/botId/workspace/taskId?`），`Workspace=项目` 降级为 `SEC-03` 目录沙箱，砍掉 70% 交叉接口 |
| **刀 2 · 节点分叉防炸缓存** | 在同一个 `sessionId` 内直接裸切 `Bot A → B → C`，导致系统提示和工具突变，炸光 96% KV Cache 并引发人设串味与工具越权 | 彻底废弃同会话裸切，改为 **「任意 `turnNodeId` 节点分叉 Fork（全新 `sessionId`）」**：每轮生成可寻址 `turnNodeId`，同/异 Bot 挑选节点分叉并必记 **`originSessionId` + `forkFromNodeId`**；原会话零干扰、缓存零击穿 |
| **刀 3 · 任务账本合一** | 人清单 / AI 清单概念分裂 + `30184` 工作台独立 JSON 双账本，导致跨进程脑裂与公网 15s 反向代理假死 | 合并为 **主库 `ctx.db` 唯一一张 `tasks` 表**（仅增加 `executor: human \| bot` 与 `patrol: none \| watch \| auto` 字段），工作台服务直接收编进主进程，严守 `#762` 迁移铁律 |
| **刀 4 · 基因与技能减脂** | 每个 Bot 各自维护一份 `USER.md`，且将全量 `SKILLS.md` 硬塞进系统提示词白烧 Token | **`USER.md` 升为全局唯一单例**；`SOUL.md` 对 AI 设为只读防对话注入固化；`SKILLS` 仅放极简索引卡，干活时再调 `load_skill` 按需读取全文 |
| **刀 5 · 总线与 Relay 收口** | 4 事件广播抢答撞车 + Relay 放在渠道侧并出现独立双总线，外部 AI 协议割裂 | 收口为 **`channel/after-receive`（单点路由 1 个入口 Bot）+ `async send`**；外部 AI（Remote Agent A / Remote Agent B）统一收编为右侧消费端 Remote Bot 适配器 |
| **刀 6 · 现役源码补 2 个地基洞** | ① `session/before-model` 多插件直接改系统文本，顺序一变就撞车；② `Memory` 缺少隔离域且旧结论 3 个月后还会反杀现行规则 | ① 将 `session/before-model` 拆为 **「分段组装（`ContextSection`）→ 模型执行」** 两阶段彻底杜绝撞车；② `Memory` 必补 **`scope` 隔离（项目/全局）+ `invalidate` 纠错废止口** |

### 8.2 五条 P0 上线必补排雷护栏（已融入红军 B `#777` 蜂群四件套）

1. **P0-1 · 后台蜂群防爆四件套 + 预算熔断**：
   - **读写分离锁**：后台派生必标 `readonly | write`（只读调研真并行；写操作必须抢 `workspace` 互斥锁或分配独立 `worktree`，彻底杜绝多子会话互相覆盖代码）；
   - **防 Fork Bomb + 级联喊停**：硬限派生深度 `maxDepth = 1`（禁止子会话再派孙会话），同时实现 **父停子级联 `abort()`**（老板一喊停，整批子会话毫秒级全部中止）；
   - **汇总屏障**：通过轻量 `swarm_batches` 汇总屏障（设置 `deadlineAt`），所有子会话终态或超时后一次性聚合简报回前台，绝不碎片消息刷屏；
   - **预算熔断与回收**：单后台子会话设置最大步数 / 最长耗时 / 同错 3 次自动熔断，主进程重启后自动执行扫尾与过期租约回收。
2. **P0-2 · 压缩重锚 + Trace 降容 95%**：
   - 超上下文窗口触发摘要压缩时，**强制清空尾部 MD5 状态并立刻重锚 `SOUL` 基因与任务锁**（避免压缩后误判跳过而失忆）；
   - 观测面板禁止每轮整段写入重复大 JSON，拆出 **`context_blobs` 哈希去重表**，公共段落按内容哈希引用只存一份，落盘存储体积直降 **95%**。
3. **P0-3 · 公网防断线 + `approval SEC-01` + `decision` 风险预审 + 双令牌防自批**：
   - `POST /api/message` 改为立即返回 **`202 Accepted` 异步受理**，配合带 **`seq` 递增序号的 SSE 断线续传**，解决手机端与公网反向代理 15s 超时假死和丢消息问题；
   - 引入 **低思考 `decision` 风险预审模型**（快速风险分级评分：低危建议放行 / 中高危标红警示），同时所有高危动作仍受 **`approval`（`SEC-01`）强制人工核验守死**；
   - 强制拆分 **`boss_admin` vs `worker_relay`** 两套独立鉴权令牌，彻底堵死外部 Worker 拿同一把凭证绕过 `SEC-01` 自己批准高危命令的 RCE 风险。
4. **P0-4 · 巡检零 Token 过滤 + 防代拍板 & 防骚扰**：
   - 定时巡检前置 **零 Token 纯代码过滤**（先用代码查状态、时间戳、文件变化：无变化则 **0 次模型推理、0 次写事件**，命中后才唤醒后台会话）；
   - `human_only` 状态任务在代码层硬拦截任何 AI 代点拍板；告警通知带指纹去重与指数退避，且常规空跑巡检绝不写入 `task.events` 污染流水表。
5. **P0-5 · 多外部中控（Agent A ⇄ Agent B）三路协同与跨机韧性**：
   - 三路协同打通：`tasks + 409 lockTags` 单向唤醒（`maxHops=1` 防循环）、`relay.peerSend({ from, to, text, taskId?, originSessionId?, forkFromNodeId?, hopCount })` 节点 Fork 传棒、共享 `VGR` 记忆同库互通，以及独立入口 Bot 独占切接 v0.8 的平滑隔离策略；
   - 叠加 Worker 心跳在线态感知、任务租约 TTL 超时自动转派、大附件 `SEC-05` 32MB 中转、回信幂等键四重跨机保活，确保弱网不丢单、不重复给飞书发双份回复。

### 8.3 V2 极简黄金主链路与三期务实排期（Phase 1 ~ Phase 3）

- **V2 极简黄金主链路**：
  `真实用户渠道（202+SSE）→ channel/after-receive（单点 1 入口 Bot）→ 前台 ≤ medium 秒回「收到，正在分析，跑完通知你」（默认最多携带最近 100 条消息，更早靠 read_session_history 按需翻查）→ 从 turnNodeId 分叉全新后台 sessionId（必记 originSessionId + forkFromNodeId · 高思考 · readonly|write · maxDepth=1）→ 低思考 decision 预审 & approval(SEC-01) 硬闸护航 → 主库唯一 tasks 表 & 内接 VGR(:30188)/FTS5 的单对象 docId/hops 记忆 → 右侧全量 seq 快照面板（internal/dispatch + Diff + SEC-02）+ swarm_batches 聚合由 async channel/send 唯一回信（桌面壳 :30189 试跑探活热更新守零停机）`
- **三期务实路线图**：
  - **Phase 1（底座先跑稳）**：真工具闭环 + `session/before-model` 两阶段拆分；**前台 `≤ medium` 秒回（默认最多携带最近 100 条消息 + 提供 `read_session_history({ sessionId?, query?, beforeIndex?, limit? })` 按需翻更早历史）+ 任意 `turnNodeId` 节点分叉后台蜂群（必记 `originSessionId + forkFromNodeId`）**；排序冻结与 MD5 前缀缓存吃满 90%+ 命中；**右侧全量内外事件 `seq` 快照面板**（`internal/dispatch` + `trace` + 全部/变量切换 + `context_blobs` 降容 95% + 相邻 Diff + `SEC-02` 脱敏）；后台防爆四件套（`readonly|write`、`maxDepth=1`、`abort()` 与 `swarm_batches` 屏障）与 **`decision` 风险预审 + `SEC-01` 审批硬闸**。
  - **Phase 2（账本收编 & 移动通道）**：`30184` 工作台合入主库 `ctx.db` 唯一 `tasks` 表（`taskId` 可为空）；全局单例 `USER.md` + `SKILLS` 索引按需 `load_skill`；上线带显式 **`docId`** 与 `scope/invalidate` 的 `SQLite FTS5` 记忆三口（统一单对象入参 `put / search / invalidate`，为接 VGR 打好契约地基）；飞书长连接 + `202` 异步 + SSE `seq` 断线续传。
  - **Phase 3（外部生态 & VGR 图谱智能 & 热更新）**：Remote Agent A / Remote Agent B 收编为右侧 `Remote Bot` 适配器（启用 `boss_admin / worker_relay` 双令牌、心跳租约与三路协同）；开启定时巡检前置零 Token 过滤与 `human_only` 硬锁；**记忆黑盒正式对接 VGR（`:30188`），解锁实体消除歧义 + `hops` 多跳图谱推理**（无 VGR 轻模式自动退化 FTS5，外部单对象契约零破坏）；落地桌面壳 **`updates/ → :30189 试跑探活 /api/health → 停旧切新 / 自动回滚`** 零停机热更新闭环。

---

## 九、#790 补充图谱：全插件用途拓扑（含 `programs`）与 `SEC-01~05` 安全攻防

1. **图 6 · 全插件用途与依赖拓扑（[`arch-06-plugins-catalog.png`](./arch-06-plugins-catalog.png)）**：
   - 将全平台 16 个插件按 **底座组（`db` / `workspaces` / `programs`）**、**推理与对话组（`bots` / `model-pi` / `mock-echo`）**、**观测与优化组（`context-fit` / `trace`）**、**行动与安全组（`decision` / `approval` / `exec` / `file-tools`）**、**入口与协作组（`web-api` / `feishu` / `relay` / `memory`）** 清晰分层，并标明各自状态（已上线 / Phase 1 已写就 / Phase 2/3 规划）与依赖连线。
   - **重点特写 `programs` 插件**：自动拉起 `:30184` 工作台与未来 `VGR :30188` 等外部伴生进程、过 `SEC-05` 周期探活、经 `GET /api/programs`（`SEC-01`）向桌面壳提供托盘菜单与 `embedded/detachable/external` 切换，并在主服务退出时通过 `SIGTERM → SIGKILL/taskkill` 强杀清净，确保 **0 孤儿进程残留**。
2. **图 7 · `SEC-01 ~ SEC-05` 五道原生安全铁律攻防图解（[`arch-07-security-sec01-sec05.png`](./arch-07-security-sec01-sec05.png)）**：
   - 基于 [`src/utils/Security.ts`](../src/utils/Security.ts)、[`src/Server.ts`](../src/Server.ts) 与 `approval` / `exec` / `file-tools` / `web-api` / `model-pi` / `programs` 实码，按「❌ 真实攻击/误操作 → 🛡️ 铁律所在文件与拦截手段 → ✅ 拦住后的确定结果（HTTP 状态码 + `SEC-0x`）」三栏展开，确保非安全背景读者 10 秒看懂防自审批 RCE、防偷密钥劫持、防 `../`/软链接越界、防命令注入与防 SSRF/32MB 炸服五条底线。
