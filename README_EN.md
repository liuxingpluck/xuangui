# 玄圭AI · XGAI

[简体中文](README.md) · [Flow guide](docs/会话流程与插件接入.md) · [Example configuration](config.example.yaml)

XGAI is a self-hosted AI assistant for desktop browsers, mobile browsers and Feishu. Each bot can use its own model, tools and workspace. You can branch a conversation, delegate work to a child session, schedule tasks and review a summary of each run.

## Local setup

Use Bun 1.3.14 or newer. Type checks also require Node.js 22.19 or newer.

```sh
bun install
bun run build:web
```

For a new installation, copy [config.example.yaml](config.example.yaml) to `cache/local/config.yaml`. Configure a provider and a bot. Set `server.enabled` to `true` and `server.host` to `127.0.0.1` for local access. Keep credentials and session data out of Git. Existing installations should continue to use their original data directory.

```sh
bun src/Serve.js --data ./cache/local --port 30086
```

Open the [desktop](http://127.0.0.1:30086/) or [mobile](http://127.0.0.1:30086/m/) interface. Feishu has a separate `channels.feishu.enabled` switch. Restart after changing either channel switch.

## Offline verification

```sh
bun scripts/Run_Message.ts --child
bun run check
bun run typecheck
bun run typecheck:checks
bun run typecheck:web
```
