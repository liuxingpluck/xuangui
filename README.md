# 玄圭AI

[English](README_EN.md) · [流程与插件接入](docs/会话流程与插件接入.md) · [配置示例](config.example.yaml)

玄圭AI（XGAI）是一个可在本地运行的多渠道 AI 助手。你可以在电脑或手机上继续同一段对话，也可以通过飞书把任务交给不同的机器人。

## 能做什么

- **对话与协作**　按机器人配置模型、工具和工作区。在已有会话上继续提问、创建分支，或把独立任务交给工作子会话。
- **知识与任务**　整理知识库、思考图和工作清单，按计划触发任务。
- **模型与渠道**　接入 OpenAI 兼容服务、本地 CLI 或 ACP。按需启用 HTTP、飞书和本地语音。
- **排查问题**　系统全景记录启动时加载的插件，每轮战报记录实际执行的步骤。需要更多细节时再查看底层日志。

## 首次运行

准备 Bun 1.3.14 或更高版本。类型检查另需 Node.js 22.19 或更高版本。

```sh
bun install
bun run build:web
```

新安装时，将 [config.example.yaml](config.example.yaml) 复制为本地 `cache/local/config.yaml`，填入模型和机器人配置。使用网页时，在已有的 `server` 节里设置 `enabled: true`，本机访问建议将 `host` 设为 `127.0.0.1`。请勿提交真实密钥或会话数据。

```sh
bun src/Serve.js --data ./cache/local --port 30086
```

打开 [桌面网页](http://127.0.0.1:30086/) 或 [手机版](http://127.0.0.1:30086/m/)。已有安装请沿用原数据目录和配置，避免切换到空数据库。飞书由 `channels.feishu.enabled` 单独控制，修改渠道开关后需要重启。

## 阅读与验证

从 [会话流程与插件接入](docs/会话流程与插件接入.md) 查看服务端和网页端的断点顺序。用下面的命令离线跟踪一次父子会话，再检查改动。

```sh
bun scripts/Run_Message.ts --child
bun run check
bun run typecheck
bun run typecheck:checks
bun run typecheck:web
```
