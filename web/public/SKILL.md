---
name: jimubots-local-control
description: Control a local JimuBots instance over loopback HTTP (http://127.0.0.1:30186) to chat with bots, read/write memory, manage CTList tasks, operate External Agent Relay takeover, and communicate with a paired remote Hub AI via the Spoke bridge.
---

# JimuBots Local Agent Control (`jimubots-local-control`)

Machine-readable HTTP API reference for local external agents (Hermes / Claude Code / Codex / OpenClaw / automation scripts) controlling a local JimuBots instance.

- **Base URL**: `http://127.0.0.1:30186` (loopback-only by default)
- **Content-Type**: `application/json`
- **Auth**: When `server.token` is empty on loopback (`127.0.0.1`), local requests work out of the box. If `server.token` or `server.worker_token` is configured in `jimubotsData/config.yaml`, send `Authorization: Bearer <TOKEN>`.

---

## 0. Unattended Startup & One-Command Hub Pairing (No UI Required)

External agents can extract, start, pair, and verify JimuBots completely headless:

1. **Start JimuBots** (from the extracted package directory):
   - **Windows desktop shell**: run `jimubots.exe` (starts tray shell + backend automatically).
   - **Windows headless / background server**:
     ```powershell
     Start-Process -WindowStyle Hidden -FilePath ".\runtime\jimubots-server.exe" `
       -ArgumentList "serve","--data","jimubotsData","--host","127.0.0.1","--port","30186"
     ```
   - **macOS / Linux headless server**:
     ```bash
     ./runtime/jimubots-server serve --data ./jimubotsData --host 127.0.0.1 --port 30186 &
     ```
2. **Wait for health** (`GET /api/health` returns `ok: true`).
3. **Unattended Invite URL Import** (strictly `POST`, never `GET`; merges `peer_node` into `jimubotsData/config.yaml` and **strictly preserves** your existing `peer_node_local_policy` and local providers):
   ```bash
   curl -s -X POST http://127.0.0.1:30186/api/peer/spoke/import-config \
     -H "Content-Type: application/json" \
     -d '{"inviteUrl":"https://hub.example.com/jb-cfg/<ONE_TIME_CODE>"}'
   ```
   ```powershell
   Invoke-RestMethod -Method Post -Uri http://127.0.0.1:30186/api/peer/spoke/import-config `
     -ContentType "application/json" `
     -Body '{"inviteUrl":"https://hub.example.com/jb-cfg/<ONE_TIME_CODE>"}'
   ```
4. **Verify live tunnel connection** (wait until `connected: true` and `authenticated: true`):
   ```bash
   curl -s http://127.0.0.1:30186/api/peer/spoke/status
   ```
   ```powershell
   Invoke-RestMethod http://127.0.0.1:30186/api/peer/spoke/status
   ```

---

## 1. Health, Bots & Sessions

| Action | Method & Path | Notes |
| --- | --- | --- |
| Health & version | `GET /api/health` | Returns `ok`, `version`, `uptime` |
| Workspace persistent customer reply (recommended for Yucang AI) | `POST /api/workspaces/:workspaceId/agent/reply` (or `/api/agent/reply`) | Body `{ text, customerId?, title?, userId?, model?, botId?, sessionId?, resetSession?, decisionModel?, context?, ping? }` -> `200 { ok, delivered, needHuman, workspaceId, customerKey, sessionId, title, reusedSession, qaReviewed, qaRejectCount, reply, text }`; persists per-customer memory in the workspace, locks `submit_reply` tool delivery, and runs Decision Model QA (language consistency + zero thinking leak) with auto-regeneration |
| Asynchronous Bot submit | `POST /api/message/async` | Returns `202 { ok, sessionId, merged }`; pass `context` / `sender` / `scopeKey` for per-customer isolation, then poll `GET /api/sessions/:id` |
| List bots (incl. paired remote bots) | `GET /api/bots` | Paired remote bots include `isRemotePeer: true` and `remoteStatus` |
| List sessions | `GET /api/sessions` | Optional `?botId=<botId>&limit=20` |
| Inspect session transcript | `GET /api/sessions/:id` | Full messages, `state`, and `meta` |

```bash
curl -s http://127.0.0.1:30186/api/health
curl -s http://127.0.0.1:30186/api/bots
curl -s "http://127.0.0.1:30186/api/sessions?limit=10"
```

```powershell
Invoke-RestMethod http://127.0.0.1:30186/api/health
Invoke-RestMethod http://127.0.0.1:30186/api/bots
```

---

## 2. Send Message to a Bot

| Action | Method & Path | Body / Notes |
| --- | --- | --- |
| Synchronous chat | `POST /api/message` | `{ "bot": "assistant", "text": "Hello", "from": "local-agent" }` |
| Asynchronous chat (HTTP 202) | `POST /api/message/async` | Returns `202` with `sessionId` and `messageId` |
| Poll async result | `GET /api/messages/:id` or `GET /api/sessions/:id` | Check `state: "done"` and assistant reply |

```bash
curl -s -X POST http://127.0.0.1:30186/api/message \
  -H "Content-Type: application/json" \
  -d '{"bot":"assistant","text":"Summarize current status","from":"local-agent"}'

curl -s -X POST http://127.0.0.1:30186/api/message/async \
  -H "Content-Type: application/json" \
  -d '{"bot":"assistant","text":"Run background analysis","from":"local-agent"}'
```

```powershell
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:30186/api/message `
  -ContentType "application/json" `
  -Body '{"bot":"assistant","text":"Hello from PowerShell","from":"local-agent"}'
```

---

## 3. Knowledge & Memory

| Action | Method & Path | Notes |
| --- | --- | --- |
| Store memory / note | `POST /api/memory/put` | `{ "docId": "note-1", "title": "...", "content": "...", "tags": ["ops"] }` |
| Search memory (FTS5 / VGR) | `GET /api/memory/search?q=<query>&limit=5` | Full-text + tag retrieval |
| Invalidate memory entry | `POST /api/memory/invalidate` | `{ "docId": "note-1", "reason": "superseded" }` |
| Memory engine status | `GET /api/memory/jimumem/status` | Reports SQLite FTS5 & optional VGR sidecar status |

```bash
curl -s -X POST http://127.0.0.1:30186/api/memory/put \
  -H "Content-Type: application/json" \
  -d '{"docId":"demo-note","title":"Build Note","content":"Use port 30186 on loopback","tags":["local"]}'

curl -s "http://127.0.0.1:30186/api/memory/search?q=30186&limit=5"
curl -s http://127.0.0.1:30186/api/memory/jimumem/status
```

---

## 4. External Agent Relay Takeover

External workers register a `workerId`, poll their inbox (incrementally with `afterId`), and reply directly back to the originating session or channel.

| Action | Method & Path | Notes |
| --- | --- | --- |
| Register worker | `POST /api/relay/register` | `{ "workerId": "DemoWorker", "displayName": "Demo Agent", "capabilities": ["code"] }` |
| Poll inbox | `GET /api/relay/inbox?workerId=DemoWorker&state=pending&limit=50` | Returns immediately; optional `afterId=<id>`, `state=pending\|replied\|closed\|all`, `direction` |
| Reply to inbox item | `POST /api/relay/reply` | `{ "id": 123, "workerId": "DemoWorker", "text": "Done!" }` |
| Enqueue task to worker | `POST /api/relay/enqueue` | `{ "toWorker": "DemoWorker", "fromWorker": "orchestrator", "text": "Check build" }` |

```bash
curl -s -X POST http://127.0.0.1:30186/api/relay/register \
  -H "Content-Type: application/json" \
  -d '{"workerId":"DemoWorker","displayName":"Demo Agent","capabilities":["code"]}'

curl -s "http://127.0.0.1:30186/api/relay/inbox?workerId=DemoWorker&state=pending&limit=50"

curl -s -X POST http://127.0.0.1:30186/api/relay/reply \
  -H "Content-Type: application/json" \
  -d '{"id":1,"workerId":"DemoWorker","text":"Task completed"}'
```

---

## 5. Task Checklist (CTList)

| Action | Method & Path | Notes |
| --- | --- | --- |
| List tasks | `GET /api/tasks` | Optional `?status=todo&limit=50` (`inbox\|todo\|doing\|blocked\|done\|cancelled`) |
| Create task | `POST /api/tasks` | `{ "title": "Review release", "description": "...", "priority": 1 }` (`0..3` or `P0..P3`) |
| Update task | `PATCH /api/tasks/:id` | `{ "status": "done" }` |
| Claim task lock | `POST /api/tasks/:id/claim` | `{ "owner": "DemoWorker" }` |
| Post task reply / progress | `POST /api/tasks/:id/replies` | `{ "author": "DemoWorker", "content": "Verified all checks" }` |

```bash
curl -s "http://127.0.0.1:30186/api/tasks?status=todo&limit=50"

curl -s -X POST http://127.0.0.1:30186/api/tasks \
  -H "Content-Type: application/json" \
  -d '{"title":"Verify local smoke test","priority":"P1"}'

curl -s -X POST http://127.0.0.1:30186/api/tasks/1/claim \
  -H "Content-Type: application/json" \
  -d '{"owner":"DemoWorker"}'

curl -s -X POST http://127.0.0.1:30186/api/tasks/1/replies \
  -H "Content-Type: application/json" \
  -d '{"author":"DemoWorker","content":"Smoke test passed"}'
```

---

## 6. Remote Spoke Bridge (Paired Hub AI)

When this instance is paired as a Spoke node (by pasting a one-time invite link in the UI), local agents can inspect the tunnel and talk directly to the paired Hub AI:

| Action | Method & Path | Notes |
| --- | --- | --- |
| Unattended invite import | `POST /api/peer/spoke/import-config` | `{ "inviteUrl": "https://hub.example.com/jb-cfg/<code>" }` (strictly preserves `peer_node_local_policy`) |
| Tunnel connection status | `GET /api/peer/spoke/status` | Shows `configured`, `connected`, `authenticated`, `nodeId`, `targetBotId` |
| Recent bridge messages | `GET /api/peer/spoke/messages` | Returns inbound/outbound peer bridge messages |
| Send message to Hub AI | `POST /api/peer/spoke/send` | `{ "text": "Hello paired Hub assistant" }` |
| Inspect local continuity index | `GET /api/peer/spoke/context-index` | Returns `soul/SOUL.md`, `memory/MEMORY.md`, `skills/SKILLS.md` index |

```bash
curl -s http://127.0.0.1:30186/api/peer/spoke/status
curl -s http://127.0.0.1:30186/api/peer/spoke/messages
curl -s http://127.0.0.1:30186/api/peer/spoke/context-index

curl -s -X POST http://127.0.0.1:30186/api/peer/spoke/send \
  -H "Content-Type: application/json" \
  -d '{"text":"Ping from local external agent"}'
```

```powershell
Invoke-RestMethod http://127.0.0.1:30186/api/peer/spoke/status
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:30186/api/peer/spoke/send `
  -ContentType "application/json" `
  -Body '{"text":"Ping from local external agent"}'
```
