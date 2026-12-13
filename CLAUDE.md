# JimuBots（积木Bot）工程宪法（CLAUDE.md）

## 1. 最高工程原则：先过门禁再谈交付
- 本仓库奉行 **「规则优先于提示词（Rules as Executable Code）」**。
- 所有自定义编码与架构硬规则均已落盘为标准 **ESLint 10 + typescript-eslint 8** 插件（`ztools/eslint-plugin-jimubots/` + `eslint.config.mjs` + `web/eslint.config.mjs`）。
- **强制动作**：每次新增或修改代码后，必须运行全部门禁且 **0 errors** 方可提交：
  - `bun run typecheck`、`bun run typecheck:checks`、`bun run typecheck:web`
  - `bun x eslint "src/**/*.ts" "src/**/*.js" "scripts/checks/**/*.ts"` 与 `bun run lint:web`
  - `bun ztools/check-rules/Check_Skeleton.ts`（四件套纯代码 ≤ 600 行）
  - `bun scripts/checks/Check_App.ts`（全仓静态扫描 + 25 项离线端到端回归探针）

## 2. 架构、独立性与锁定技术栈铁律
1. **必用 `Cordis 4` + `Bus` 显式总线**：核心服务与 12 个内置插件一律基于 `cordis@4.0.0-rc.12`；所有跨插件调用、属性读取与事件派发必须经 `src/Bus.ts`（`Mount` / `CallFn` / `ReadVal` / `Emit` / `On` 等首字母大写公开方法），受 O(1) `Map` 清单白名单与精确 `src/` 相对 `file:line` 追踪保护（`src/trace/CallSiteResolver.ts` + 编译期 `__loc` 插件）。
2. **彻底独立，严禁跨仓 `import` 历史仓库**：`jimubots` 是完全独立仓库，严禁触碰相邻受保护历史仓或线上运行数据目录。
3. **锁定核心开源技术栈**：
   - **后端**：`cordis@4`、`fastify@5` + `@fastify/websocket`、`yaml@2`、`drizzle-orm@0.45`、`bun:sqlite`、`@larksuiteoapi/node-sdk`。
   - **前端**：`react@19`、`antd@6`、`zustand@5`、`@xyflow/react@13`（统一无限画布 `web/shared/flow/JimuFlowCanvas.tsx`）、`@tiptap/*`（唯一富文本编辑器）、`react-virtuoso`，并保持 `React.lazy` 路由分包。
   - **数据库单源真理铁律**：所有业务表一律以 `drizzle-orm` `sqliteTable(...)` 为唯一表结构源，经 `src/plugins/store/Index.ts` 的 `store.registerDrizzleTable` 自动建表并通过 `store.transaction` 原子提交，为未来兼容 MySQL / PostgreSQL 留好清晰边界；离线升级脚本统一走 `bun scripts/Db_Upgrade.js`。

## 3. 物理隔离与运行端口段
- **代码目录**：独立位于 `source/jimubots/`，后端源码根目录为 `src/`（全量 TypeScript），前端（PC + 手机 `/m/`）统一位于 `web/`。
- **专属端口段**：S8 隔离档案 `30085~30089`（壳控制 `:30085`、主服务 `:30086`、试跑 `:30089`）；传统档案 `30185~30189`。
- **本机优先防弹窗**：开发与离线测试一律绑定 `127.0.0.1`（测试用临时端口 `0` 并即时 `close()`），严禁在源码或测试中硬编码机器绝对路径（`JM007`）。

## 4. 架构骨架、中文注释与嵌套深度规范
- **四件套主线骨架**：`src/Main.ts`、`src/Resources.ts`、`src/sessions/Sessions.ts`、`src/Tools.ts`，四文件**去注释纯代码合计严控 ≤ 600 行**（现行 `589/600` 行；中文注释与空行不计入纯代码行，**严禁为压行数删除或压缩中文注释**）。
- **单向依赖红线**：`src/` 下除 `src/plugins/` 外的骨架与工具模块严禁反向导入任何 `src/plugins/*`；仅允许 `src/Main.ts` 显式装配 `src/plugins/Index.ts`。
- **防天书控制流护栏**：
  - `JM001`：仅放行单行极简三元赋值（≤105 字符、无嵌套、至多 1 个逻辑符），复杂条件一律写清晰 `if` 块。
  - `max-depth: 3`（ESLint 硬门禁）：`if`/`for`/`while`/`switch` 控制流嵌套**硬上限 3 层、首选拍平至 ≤ 2 层**（用早返回/早 `continue` 守卫拍平，但不人为拆分零散单调用方小函数）。
  - `JM009`：单行宽 ≤ 120 字符，禁止在函数调用参数内嵌套 `await`。
- **可读性中文注释与函数内双空行分区风格**：
  - 文件头写清核心职责、自有表/路由/常量与上下游调用关系；大区块之间用 `//==========================================================` 分隔。
  - `JM011`：`interface` 与行内对象类型成员同行末尾附带纵向对齐的 `/** 中文说明 */`。
  - `JM012`：所有函数、类方法与构造函数上方附带清晰中文 JSDoc（说明做什么、谁调用、关键边界）。
  - **函数内双空行视觉分区**：非平凡函数内部将同一逻辑步骤的紧凑语句归成一块，不同逻辑块之间用**两个空行**隔开并在块首写一句中文步骤注释（如 `// 1. ...`），一眼看清全貌。
- **对象型入参规范**：跨模块/对外服务方法及 `≥ 2` 个可选配置参数的业务函数优先采用单对象入参，单参极简工具函数保持直传。

## 5. P0 安全铁律（原生焊死）
- **SEC-01**：默认仅放行真实回环 Socket IP（忽略伪造 `X-Forwarded-For`），远端请求强制 `Bearer <token>` 校验；管理/写配置/审批接口严格校验身份。
- **SEC-02**：配置写、日志与响应体内置敏感凭据自动脱敏（`RecordUtils.scrubSecretText` / `ConfigUtils`）；开源发布前跑 `bun scripts/Export_Clean_Release.ts --check-only`。
- **SEC-03**：文件读写、附件与静态托管统一经 `src/utils/PathGuard.ts` 与 `realpath` 校验工作区边界，阻断 `..`、空字节与符号链接逃逸。
- **SEC-04**：命令执行与工具调用受工作区根路径校验与前置关口拦截，拒绝危险元字符与越权路径。
- **SEC-05**：外联与伴生服务请求强制协议/回环端口/私网元数据边界校验与超时中止控制。
