# Stage 1 决策提案：四件套极简骨架与 P0 安全底座落盘

> **历史归档提示**：本文为 Stage 1 早期立项提案（已全面落地并演进至 `v0.8.107`）；现行最新源码结构请直接参阅 [源码导读与启动链路详解.md](./源码导读与启动链路详解.md)。
> **状态**：待工作台拍板（Stage 0 规则引擎 `JM001`–`JM010` + 最小 HTTP 底座已 0-error 跑通）
> **硬约束基线**：
> 1. 全部代码 100% 过 `npm run check:rules`（`JM001`–`JM010` 零违规，骨架 4 文件合计 ≤ 600 行）。
> 2. [`rules/SECURITY_INVARIANTS.md`](../rules/SECURITY_INVARIANTS.md) 全部 5 项 P0 安全铁律（`SEC-01`–`SEC-05`）作为 Stage 1 首要基础设施焊死，不留后补债。

---

## 一、Stage 1 目标轮廓
在现有 Stage 0 底座之上，搭起 JimuBots **四件套极简主线骨架** + **原生安全基础设施**（不含具体业务渠道插件重搬运）：
1. **`src/Main.ts`**（装配入口）：读取 `jimubotsData/config.yaml`、组装 `Resources / Sessions / Tools / Server`、仅通过 `src/plugins/Index.ts` 显式挂载插件（严守 `JM010`）。
2. **`src/Resources.ts`**（资源与安全网关）：配置读取/脱敏写入（`SEC-02`）、鉴权核验 `requireVerified` / `isLocal`（`SEC-01`、`SEC-02`）、统一外链校验器（`SEC-05`）。
3. **`src/Sessions.ts`**（会话状态机与审批闸门）：统一会话上下文调度 + `Approval.decide()` 强制拦截 `!verified`（`SEC-01`）。
4. **`src/Tools.ts`**（工具注册表与安全沙盒）：只读文件检索 `realpath` 工作区边界守卫（`SEC-03`）与命令白名单 CWD 锁死 + 元字符硬拒（`SEC-04`）。

---

## 二、请老板拍板的 3 个核心选择题

### 决策 1：主线事件总线与插件装配机制
- **方案 A（推荐 · 零外部框架轻量自研 Typed EventBus）**：在 `src/utils/Bus.ts` 用 ~60 行纯 TS 实现强类型 `on / emit / serial / request` 总线，零第三方框架黑盒，方便 `check:rules` 与单步调试，且四件套体积极小。
- **方案 B（沿用 S7 的 Cordis 插件容器）**：直接引入 `cordis` 作为 IoC 容器，老插件迁移语法更接近，但需引入外部运行时依赖与框架约定。

### 决策 2：老版 `src7` 资产的渐进迁移策略
- **方案 A（推荐 · 契约先行 + 逐模块白盒重写）**：JimuBots 严禁任何源码直接 `import ../jmbots/src7`，仅将 `src7` 当作业务需求对照说明书；按「安全底座 → 会话/审批 → 单个模型 Provider → 单个渠道」逐块重写，每块上线必配规则 0-error + 红军对抗单测。
- **方案 B（过渡期薄适配层复用）**：Stage 1 临时允许通过适配器调用少量 `src7` 纯工具逻辑，等 Stage 3 再拆离（优点是短期快，缺点是易把旧债与不合规风格带入新仓）。

### 决策 3：Stage 1 验收范围与首批垂直闭环
- **方案 A（推荐 · 骨架 + 5 项 P0 安全铁律红军单测全绿 + 1 个 Mock Echo 插件）**：先跑通「四件套 ≤ 600 行 + `SEC-01`~`SEC-05` 专属攻击向量拦截单测 + `/api/health` 与 `/api/sessions` 端到端闭环」，零外部 API Key 依赖，Stage 2 再接入真实大模型与飞书。
- **方案 B（Stage 1 同步接入 1 个真实大模型 Provider）**：在方案 A 基础上直接打通 1 个 OpenAI 兼容模型流式对话（需要配置测试 Key 与外联校验联调）。

---

## 三、Stage 1 完成判据（拍板后即按此验收）
1. `npm run check:rules` 全仓 **0 errors**，且 `src/Main.ts + Resources.ts + Sessions.ts + Tools.ts` 合计 **≤ 600 行**；
2. `SEC-01`–`SEC-05` 每条均具备「攻击构造用例（必拒）+ 合法调用用例（必过）」自动化红军单测；
3. 全套测试继续绑定 `127.0.0.1:0`，零触碰历史遗留仓库与旧数据目录，零触发 Windows 编译或防火墙弹窗。
