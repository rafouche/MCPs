# UniFi MCP Server

## Secrets Required
```
wrangler secret put UNIFI_API_KEY            # primary account, unifi.ui.com > Settings > API Keys
wrangler secret put UNIFI_API_KEY_<LABEL>    # optional, one per other account (A-Z, 0-9, _)
wrangler secret put MCP_AUTH_TOKEN           # required before any extra key is used
```

## Multiple accounts
A personal UniFi API key belongs to the UI account that made it. To reach
consoles owned by another account without changing ownership, that owner
creates a **Read Only** key and it is added as `UNIFI_API_KEY_<LABEL>`. No code
change or redeploy is needed. Then:

- List tools merge every account and tag each row with `account`.
- Calls about one console try the keys until one is allowed.
- `list_accounts` shows each key's access and which ones fail.
- Extra keys are ignored until `MCP_AUTH_TOKEN` is set.
- `/status` shows the primary account only, unless `UNIFI_STATUS_ALL_ACCOUNTS`
  in `wrangler.jsonc` is `"true"` (that route needs no token).

## Setup in UniFi
1. Log into unifi.ui.com as the account that owns the consoles
2. Go to Settings → API Keys
3. Create New API Key, Site Manager access **Read Only**

## Deploy
```
npm install
wrangler deploy
```

## Routes
- `POST /mcp` — MCP JSON-RPC endpoint for Claude
- `GET /status` — NOC wallboard: per-host device online/offline counts
- `GET /health` — Health check

## Claude.ai Integration URL
`https://unifi-mcp.<account>.workers.dev/mcp`

## Test Commands (CMD — verified working on Windows)

Health check:
```cmd
curl https://unifi-mcp.young-math-a33a.workers.dev/health
```

List tools (confirms MCP is reachable and credentials work):
```cmd
curl -X POST https://unifi-mcp.young-math-a33a.workers.dev/mcp -H "Content-Type: application/json" -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}"
```

NOC status endpoint:
```cmd
curl https://unifi-mcp.young-math-a33a.workers.dev/status
```

> **Note:** PowerShell quoting is unreliable for JSON bodies. Use CMD (cmd.exe) for curl test commands.

## Inbound auth (MCP_AUTH_TOKEN)
Follows the repo's standing rule (see `CLAUDE.md`, "STANDING RULE: inbound
auth for every Worker"). Set `MCP_AUTH_TOKEN` as a Cloudflare **Secret**
(Worker > Settings > Variables and Secrets, type Secret), never a plain-text
variable; `wrangler.jsonc` has `"keep_vars": true` so a deploy never removes
it. Once set, every request needs `Authorization: Bearer <token>` except
`/health`, `/status`, which the wallboard polls without a token. Until it's set the Worker
accepts any caller. Add `-H "Authorization: Bearer <token>"` to the `/mcp`
test commands above once the token is on.

## Raw read-only tool
`unifi_api_get` (Site Manager API) and `unifi_network_get` (a console's Network API through the cloud connector) calls any GET endpoint of the vendor API the named tools don't
cover (HelpDeskAgent's resolver uses it for diagnostics). GET only; there is
no raw write tool.
