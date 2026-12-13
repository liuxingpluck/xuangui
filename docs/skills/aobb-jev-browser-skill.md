---
name: aobb-jev-browser-skill
description: System-1 / System-2 三层解耦浏览器控制规范：AOBB 纯原子层（127.0.0.1:30098）↔ 独立 JEV 多选快决策插件（@earendil-works/pi-ai 原生 classify + TypeSafe 三原语 + NetProxy 代理直连）↔ 双环编排器（aobb_fast_loop）。
---

# AOBB × JEV System-1 / System-2 双环浏览器控制技能（Skill）

本规范定义 JimuBots `jev-decision` 插件的**三层解耦架构**、AOBB 本地多开舱原子契约、`@earendil-works/pi-ai` 原生分类器接入（含 TypeSafe `Choice` / `Score` / `Bool(noul)` 三大原语与 `typesafe-ai/skills` 最佳实践）、`config.yaml` 独立代理配置及 System-1 / System-2 双环协作流程。

---

## 一、三层严格解耦架构

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ 外环 System-2 慢模型（规划、跨步推理、里程碑验收）                               │
│ 调用工具 `aobb_fast_loop` 或 HTTP `POST /api/jev/browser-loop`                │
└───────────────────────────────┬────────────────────────────────────────────┘
                                ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ Layer 3：双环编排器（DualLoopOrchestrator）                                   │
│ 1. 读紧凑多浏览器/标签页快照 -> 2. S0 <5ms 门禁 -> 3. 组 A/B/C 选择题          │
│ -> 4. 调 Layer 1 快决策 -> 5. 遇 DONE/S2/HUMAN 停机或调 Layer 2 执行          │
└───────────────┬───────────────────────────────────┬────────────────────────┘
                ▼                                   ▼
┌───────────────────────────────┐   ┌────────────────────────────────────────┐
│ Layer 1：独立 JEV 多选快决策引擎 │   │ Layer 2：纯原子 AOBB 浏览器适配器           │
│ (`JevChoiceEngine.ts`)        │   │ (`AobbAtomicAdapter.ts`)               │
│ • 领域无关、无状态、tools=[]    │   │ • 零 AI 逻辑，仅调 :30098 + CDP         │
│ • 经 pi-ai `classify()` 直连： │   │ • 仅操控已运行且在白名单内的实例          │
│   - `typesafe-system-one`     │   │ • `readonly` 硬拦截写/输入/敏感动作     │
│   - `openai-decisions`        │   │ • 永不自启未开浏览器 / 永不关闭浏览器      │
│   - `cloudflare-workers-ai`   │   └────────────────────────────────────────┘
│   - `llama-cpp-classify`      │
│   + Chat Completions 回退     │
│ • 强制三大保留项：              │
│   ESCALATE_S2 / HUMAN / DONE  │
│ • NetProxy 每供应商独立代理     │
└───────────────────────────────┘
```

### 核心设计铁律
1. **Layer 1 零浏览器知识**：`JevChoiceEngine` 只接收领域无关的 `{ goal, contextSummary, options, images?, reservedOptions? }`，严格强制 `tools: []`，仅输出单选键。任何幻觉选项键、低置信度（`< 0.72`）、超时（默认 `3000ms`）或网络异常均自动安全降级至 `ESCALATE_S2` 并附带 `fallbackReason`。
2. **优先使用 `@earendil-works/pi-ai` 原生 `classify()` API（#709 + #102）**：
   - 统一通过 `@earendil-works/pi-ai/api/typesafe-system-one.lazy`（及 `openai-decisions.lazy`、`cloudflare-workers-ai-system-one.lazy`、`llama-cpp-classify.lazy`）发起结构化分类调用，不手写重复客户端协议；
   - 经由 `NetProxy.createProviderFetch({ policy })` 向 `ClassifierOptions.fetch` 注入供应商级独立出站代理（如 `http://127.0.0.1:7892`），同时外层叠加 `redirect: 'manual'` 与 SEC-05 核验；
   - 对非分类器模型（如 OpenRouter `gpt-4o-mini`）自动降级为单轮 `POST /v1/chat/completions`（`tools: []` + `response_format: { type: 'json_object' }`）。
3. **Layer 2 零 AI 逻辑**：`AobbAtomicAdapter` 不拼接任何提示词，仅负责与本机 AOBB 控制端口 `http://127.0.0.1:30098` 和已运行实例的 CDP 端口通信（通过 `NetProxy.fetchLoopbackDirect` 绕过系统代理）。
4. **永久 AOBB 安全政策**：
   - 仅触碰显式授权的运行中配置文件白名单（例如 `profile-us-west`、`profile-us-east`、`profile-direct`）；
   - **严禁调用 `/api/v1/ai/ensure` 拉起未运行的实例**，严禁自启非 AOBB 浏览器，严禁关闭已开浏览器；
   - 导航统一携带 `reuseOwnTab: true`，绝不劫持用户手工打开的标签页。

---

## 二、TypeSafe 三大分类原语与 `typesafe-ai/skills` 工程模式

参考 TypeSafe 官方 `typesafe-ai/skills` 及 `@earendil-works/pi-ai` 内置 `ClassifierQuestion` 类型，`JevChoiceEngine` 同时支持单选路由与批量多原语评估（`classifyQuestions`）：

| 原语类型 | `pi-ai` 类型与线协议映射 | 核心职责与工程用法 | 典型适用场景 |
|---|---|---|---|
| **Choice（概率多选路由）** | `type: "choice"` -> `criteria: Record<string, string>` | 在互斥动作集（`A..Z`）及强制系统保留项（`ESCALATE_S2` / `ESCALATE_HUMAN` / `DONE`）间返回校准概率分布 `probabilities` 与 `confidence` | 浏览器下一步动作路由、路由分诊；`confidence < 0.72` 自动退回外环 System-2 |
| **Bool / Noul（极速二元筛查）** | `type: "bool"` -> 线上映射为 `type: "noul"`（`criteria: { true, false }`） | 零生成 Token 返回精确校准概率 `[0, 1]`，延迟最低、适合高并发门控预审 | 判断 `goal_reached`、`needs_human_auth`、`modal_blocking` 快速二元布尔判定 |
| **Score（标量分级评估）** | `type: "score"` -> `criteria: string[]`（有序级别 rubric） | 对页面匹配度、风险分值或进展完成度给出校准连续标量分 `score` 与 `confidence` | 多标签页候选相关性打分、操作前后进度评估与置信度排序 |

### 推荐组合模式（Single Round-Trip Multi-Question + Image Assets）
- **同轮混合问题**：一次 `/v1/systemone` 请求可在 `questions` 字典中同时提交 `is_goal_done`（`bool` -> `noul`）、`next_action`（`choice`）与 `progress_score`（`score`），无需多次往返；
- **可选多模态快照资产**：传入最多 4 张 `png/jpeg/webp` 页面截图时，`@earendil-works/pi-ai` 会自动识别 TypeSafe 直连（编码为 `assets` 并附带 `TypeSafe-Danger-Zone-Images: true` 请求头）或 OpenRouter（`state-image-urls`）；
- **提示词防注入设计原则**：将不可信网页上下文隔离在结构化 `state` JSON 对象内，`criteria` 仅保留动作短语义与固定判别标准，禁止将不可信文本提升为系统指令。

---

## 三、`config.yaml` 官方 TypeSafe JEV 直连 + 代理配置示例

JimuBots 通过 `NetProxy.ts` 为每个供应商提供请求级独立出站代理（绝不污染全局 `process.env.HTTP_PROXY`）。官方 TypeSafe SystemOne 接口经本机 LA Clash 代理（`http://127.0.0.1:7892`）出站配置如下：

```yaml
providers:
  jev:
    api: typesafe-system-one
    base_url: https://api.typesafe.ai/v1
    api_key: "ts_your_official_typesafe_api_key"
    proxy: "http://127.0.0.1:7892"
    models:
      - jev-latest

  # 可选备用：OpenAI Decisions 原生决策端点或兼容 Chat 端点
  openai_fast:
    api: openai-decisions
    base_url: https://api.openai.com/v1
    api_key: "sk-proj-..."
    proxy: "http://127.0.0.1:7892"
    models:
      - gpt-5-mini

plugins:
  - name: db
  - name: auth
  - name: security-gate
  - name: runtime-tools
  - name: agent-core
  - name: jev-decision
    config:
      aobb_base_url: "http://127.0.0.1:30098"
      allowed_profiles:
        - profile-us-west
        - profile-us-east
        - profile-direct
```

> **安全约束（SEC-05 + SEC-02）**：
> - 当 `base_url` 包含 `typesafe.ai` 时，即使 `api` 写作 `openai-completions`，`JevChoiceEngine` 也会自动识别并切换为 `@earendil-works/pi-ai` `typesafe-system-one` 原生协议（`POST /v1/systemone`）；
> - 配置 `proxy: http://127.0.0.1:7892` 时，目标 `base_url` 必须为公网 `https:`（禁止经第三方代理转发内网或明文 `http:` 密钥）；
> - 本机回环 AOBB（`:30098`）与 CDP 端口走 `fetchLoopbackDirect`，自动免疫代理劫持；
> - 错误日志与观测快照统一经过 `security.maskInlineSecrets` 脱敏，绝不回显 `api_key`。

---

## 四、AOBB 本地控制面原子契约（`http://127.0.0.1:30098`）

| 原子能力 | 对应底层接口 | 契约说明 |
|---|---|---|
| 实例发现 | `GET /api/v1/ai/instances` | 仅筛选 `running === true` 且命中 `allowedProfiles` 的实例 |
| 标签页列举 | `GET /api/v1/ai/instances/:id/pages` | 获取 `tabId` / `title` / `url` / `active`，生成省 Token 摘要 |
| 页面快照 | `POST /api/v1/ai/instances/:id/snapshot` | 传 `{ pageId, maxElements: 80, maxTextChars: 4000 }`，再经 `distillCompactDomSnapshot` 蒸馏脱敏 |
| 原子交互 | `POST /api/v1/ai/instances/:id/act` | 支持 `click` / `type`（即 `input`）/ `scroll`；仅在模式允许且通过 S0 门禁时执行 |
| 标签页切换 | `GET http://127.0.0.1:<cdpPort>/json/activate/:tabId` | 直接通过运行中实例的本机 CDP 端口切换活跃标签页 |
| 安全导航 | `POST /api/v1/ai/instances/:id/navigate` | 强制传 `reuseOwnTab: true`，且 URL 必须通过 SEC-05 `validateOutboundUrl` 校验 |

### S0 确定性人工门禁（`< 5ms`，零 LLM 消耗）
在每步调用 Layer 1 前，Layer 2 先执行全量原始快照确定性门禁扫描，命中以下任一条件立即暂停内环并返回 `status: "escalate_human"`：
1. **人机验证（CAPTCHA）**：Turnstile / reCAPTCHA / hCaptcha / 滑块拼图 / Cloudflare Challenge；
2. **Google 二次验证（Google Reauth）**：`accounts.google.com` 登录挑战、`/reauth`、`Verify it's you`；
3. **通用登录认证**：密码框、`OTP` / `2FA` / `MFA` 输入框、登录弹窗/表单；
4. **支付结账**：`/checkout` / `/payment`、收银台、立即支付、银行卡 CVV；
5. **高危不可逆操作**：永久删除账号、清空数据、删库、资金转账与提现。

---

## 五、工具与受保护 HTTP 接口契约

### 1. System-2 慢模型工具：`aobb_fast_loop`
仅对 `front` / `work` / `background` 会话开放（严禁向 `guest` 暴露）。

```json
{
  "goal": "在当前开源仓库文档页中翻阅到 API Reference 章节并停留在概览区",
  "mode": "readonly",
  "allowedProfiles": ["profile-us-west", "profile-us-east"],
  "maxSteps": 8,
  "providerId": "jev",
  "model": "jev-latest",
  "timeoutMs": 3000,
  "minConfidence": 0.72
}
```

### 2. HTTP 管理接口（强制 SEC-01 `boss_admin` 鉴权）
- `POST /api/jev/choose`：直接调用 Layer 1 纯多选引擎（需本机回环或远端 `boss_admin` 令牌；匿名返回 `401 SEC-01`，非管理员角色返回 `403 SEC-01`）。
- `POST /api/jev/browser-loop`：直接调用 Layer 3 双环编排器（同级 SEC-01 鉴权）。

### 3. 典型返回结构与外环交接约定
- `status: "done"`：子目标已达成，外环可继续下一阶段规划或汇总结果；
- `status: "escalate_human"`：触发 S0 人工门禁或模型主动申请人工介入，必须提醒人类操作员处理后再继续；
- `status: "escalate_s2"` / `"max_steps_reached"`：附带 `trace`（紧凑步级轨迹）与 `finalObservation`（末帧蒸馏快照），外环慢模型据此执行深度推理或调整子目标。
