export interface Env {
  MCP_AUTH_TOKEN?: string; // optional inbound bearer token - see the check at the top of fetch()
  NINJA_BASE_URL: string;
  NINJA_CLIENT_ID: string;
  NINJA_CLIENT_SECRET: string;
  // User-context OAuth (2026-09-22). NinjaOne refuses POST /device/{id}/script/run
  // (and ticket writes) to a client-credentials token: 403 user_context_required.
  // Only a token obtained by a person signing in (authorization code + refresh
  // token grants, offline_access scope) can run scripts. GET /oauth/start on
  // this Worker sends that person to NinjaOne's sign-in once; the callback
  // stores the refresh token in the NINJA_TOKENS KV namespace, and getToken()
  // prefers it from then on, refreshing as needed. With no stored token the
  // Worker falls back to client credentials, so reads keep working either way.
  NINJA_TOKENS?: KVNamespace;
  NINJA_OAUTH_REDIRECT?: string; // default: https://<this worker>/oauth/callback
}

const OAUTH_SCOPES = "monitoring management control offline_access";
const CC_SCOPES = "monitoring management control";
const KV_KEY = "oauth";

type StoredOAuth = { access_token?: string; expires_at?: number; refresh_token: string; obtained_at: number; refreshed_at?: number; last_error?: string; last_error_at?: number; note?: string };

// Token caching, cheapest layer first (2026-11-11 - the KV write quota fix):
//   1. cachedToken: module memory. A warm isolate never touches KV.
//   2. NINJA_TOKENS KV, read once per cold isolate: a stored access token with
//      more than 60 s left is reused as is.
//   3. Only a true miss/expiry refreshes: ONE KV put per refresh.
// The KV record is deliberately written WITHOUT expirationTtl (unlike
// peplink-mcp's disposable access token): it also holds the signed-in user's
// refresh token, and a TTL would delete that sign-in after an hour. The
// absolute expiry (expires_at) lives in the value instead.
// Outage that prompted this: the stored refresh token went dead (invalid_token
// since 2026-10-21) and the old catch block wrote last_error to KV on EVERY
// failed refresh, once per cold isolate - ~400 reads and ~400 writes a day,
// 1:1, against the 1,000-writes/day free limit. A failed refresh now writes at
// most once per FAIL_BACKOFF_MS, and only for a definitive 4xx rejection.
let cachedToken: { token: string; expires: number; minted: number; source: "user" | "client_credentials" } | null = null;
let tokenInflight: Promise<string> | null = null;
const FAIL_BACKOFF_MS = 60 * 60 * 1000;

async function tokenRequest(env: Env, body: Record<string, string>): Promise<{ access_token: string; expires_in: number; refresh_token?: string }> {
  const res = await fetch(`${env.NINJA_BASE_URL}/ws/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.NINJA_CLIENT_ID, client_secret: env.NINJA_CLIENT_SECRET, ...body }).toString(),
  });
  if (!res.ok) throw Object.assign(new Error(`NinjaOne auth failed (${res.status}): ${await res.text()}`), { status: res.status });
  return await res.json() as { access_token: string; expires_in: number; refresh_token?: string };
}

async function readStored(env: Env): Promise<StoredOAuth | null> {
  if (!env.NINJA_TOKENS) return null;
  const raw = await env.NINJA_TOKENS.get(KV_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw) as StoredOAuth; } catch { return null; }
}

// When the last refresh failure was recorded. Records written before
// last_error_at existed carry the time as the ISO prefix of last_error.
function failedAt(s: StoredOAuth): number {
  if (s.last_error_at) return s.last_error_at;
  const t = s.last_error ? Date.parse(s.last_error.split(" ")[0]) : NaN;
  return Number.isNaN(t) ? 0 : t;
}

// Prefer the user-context token when one is stored; refresh it when it has
// under 60 s left; keep the newest refresh token NinjaOne hands back. On a
// failed refresh the call falls back to client credentials so read-only work
// never stops - script runs then fail with user_context_required until
// someone signs in again at /oauth/start. `force` skips the memory cache and
// `rejected` is a token the API just 401'd, which must not be handed back
// (same shape as peplink-mcp's getToken). Concurrent callers in one isolate
// share a single in-flight load. Never logs a token.
async function getToken(env: Env, force = false, rejected?: string): Promise<string> {
  if (!force && cachedToken && cachedToken.expires > Date.now() + 60000) {
    console.debug("ninja token cache hit (memory)");
    return cachedToken.token;
  }
  if (tokenInflight) return tokenInflight;
  tokenInflight = loadToken(env, rejected);
  try {
    return await tokenInflight;
  } finally {
    tokenInflight = null;
  }
}

async function loadToken(env: Env, rejected?: string): Promise<string> {
  const usable = (s: StoredOAuth) => !!s.access_token && s.access_token !== rejected && !!s.expires_at && s.expires_at > Date.now() + 60000;
  const stored = await readStored(env);
  if (stored && stored.refresh_token) {
    if (usable(stored)) {
      cachedToken = { token: stored.access_token!, expires: stored.expires_at!, minted: stored.refreshed_at ?? stored.obtained_at, source: "user" };
      console.debug("ninja token cache hit (kv)");
      return stored.access_token!;
    }
    if (Date.now() - failedAt(stored) < FAIL_BACKOFF_MS) {
      console.debug("ninja token: user-context refresh is in its failure backoff, using client credentials");
    } else {
      try {
        console.debug("ninja token refresh (user context)");
        const data = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: stored.refresh_token });
        const next: StoredOAuth = { ...stored, access_token: data.access_token, expires_at: Date.now() + data.expires_in * 1000, refresh_token: data.refresh_token || stored.refresh_token, refreshed_at: Date.now(), last_error: undefined, last_error_at: undefined };
        await env.NINJA_TOKENS!.put(KV_KEY, JSON.stringify(next));
        cachedToken = { token: data.access_token, expires: next.expires_at!, minted: Date.now(), source: "user" };
        return data.access_token;
      } catch (err) {
        const message = (err as Error).message;
        // Refresh tokens can rotate: if another isolate won the race, the one
        // just used is spent and this call fails. Use the winner's token, and
        // never write a stale copy of the record back over it.
        const latest = await readStored(env);
        if (latest && latest.refresh_token && usable(latest)) {
          cachedToken = { token: latest.access_token!, expires: latest.expires_at!, minted: latest.refreshed_at ?? latest.obtained_at, source: "user" };
          console.debug("ninja token cache hit (kv, another isolate refreshed first)");
          return latest.access_token!;
        }
        console.warn(`ninja token refresh failed (user context): ${message}`);
        const status = (err as { status?: number }).status ?? 0;
        const base = latest ?? stored;
        if (status >= 400 && status < 500 && Date.now() - failedAt(base) >= FAIL_BACKOFF_MS) {
          try { await env.NINJA_TOKENS!.put(KV_KEY, JSON.stringify({ ...base, last_error: `${new Date().toISOString()} ${message}`, last_error_at: Date.now() })); } catch { /* ignore */ }
        }
      }
    }
  }
  console.debug("ninja token refresh (client credentials)");
  const data = await tokenRequest(env, { grant_type: "client_credentials", scope: CC_SCOPES });
  cachedToken = { token: data.access_token, expires: Date.now() + (data.expires_in * 1000), minted: Date.now(), source: "client_credentials" };
  return data.access_token;
}

function redirectUri(env: Env, request: Request): string {
  return (env.NINJA_OAUTH_REDIRECT || `${new URL(request.url).origin}/oauth/callback`).trim();
}

async function oauthStatus(env: Env): Promise<Record<string, unknown>> {
  const stored = await readStored(env);
  const hasRefresh = !!(stored && stored.refresh_token);
  const accessValid = !!(stored?.expires_at && stored.expires_at > Date.now());
  const refreshFailing = hasRefresh && !!stored?.last_error && !accessValid;
  return {
    kv_bound: !!env.NINJA_TOKENS,
    user_context: hasRefresh,
    user_context_working: hasRefresh && !refreshFailing,
    obtained_at: stored?.obtained_at ? new Date(stored.obtained_at).toISOString() : null,
    refreshed_at: stored?.refreshed_at ? new Date(stored.refreshed_at).toISOString() : null,
    access_token_expires_at: stored?.expires_at ? new Date(stored.expires_at).toISOString() : null,
    last_error: stored?.last_error ?? null,
    note: !hasRefresh
      ? "No user-context token stored: script runs will be refused by NinjaOne (user_context_required). Sign in once at /oauth/start."
      : refreshFailing
        ? "The stored refresh token is being rejected, so calls are using client credentials and script runs will be refused (user_context_required). Sign in again at /oauth/start."
        : "Script runs use the signed-in user's context.",
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// POST /device/{id}/script/run body: a library script by id, or an
// "Install Application" / built-in automation by uid (type ACTION). NinjaOne's
// /automation/scripts listing does not include installer automations, so
// their uid comes from the caller (the remediation whitelist entry) - it is
// the sourceConfigUid on the ACTION activities such a run produces.
function scriptRunBody(args: Record<string, any>): Record<string, unknown> {
  // NinjaOne's `parameters` is a STRING (the script's command-line/preset
  // parameters), not a map - an object gets 400 "Cannot deserialize value of
  // type java.lang.String from Object value" (first real run, 2026-09-22).
  // Accept a string as-is, turn a map into "key=value" pairs, omit when empty.
  // runAs is NinjaOne's own identifier: "system" (lowercase) is the built-in
  // SYSTEM account; anything else is looked up as a stored credential name,
  // and "SYSTEM" in caps failed a real run with "Unable to retrieved
  // credential information" / "Node credential access denied" (2026-09-22).
  const runAsRaw = String(args.runAs ?? "system");
  const body: Record<string, unknown> = { runAs: /^system$/i.test(runAsRaw) ? "system" : runAsRaw };
  const p = args.parameters;
  if (typeof p === "string" && p.trim()) body.parameters = p.trim();
  else if (p && typeof p === "object" && Object.keys(p).length) body.parameters = Object.entries(p).map(([k, v]) => `${k}=${v}`).join(" ");
  if (args.script_uid) { body.type = "ACTION"; body.uid = String(args.script_uid); }
  else if (args.script_id !== undefined && args.script_id !== null) { body.id = Number(args.script_id); }
  else throw new Error("script_id or script_uid is required.");
  return body;
}
// Verified 2026-09-21: a client-credentials API key CAN run library scripts
// by id but NinjaOne refuses type ACTION (installer automations by uid) with
// 403 user_context_required - those need a user-context (authorization-code)
// token this Worker does not hold. Say so plainly instead of a bare 403.
async function runScriptPost(env: Env, args: Record<string, any>): Promise<unknown> {
  try {
    return await ninjaPost(env, `/device/${args.device_id}/script/run`, scriptRunBody(args));
  } catch (err) {
    const msg = (err as Error).message;
    if (/user_context_required/.test(msg)) {
      throw new Error(`NinjaOne refused the script run: POST /device/{id}/script/run needs a USER-context token (a person signed in through the authorization-code flow), and this Worker is currently using a client-credentials token that has none (user_context_required). This is NinjaOne's rule for every script and automation run, not a permissions setting on the script. Fix: an admin opens this Worker's /oauth/start once and signs in to NinjaOne; from then on runs use that user's context. Nothing ran. Original: ${msg}`);
    }
    throw err;
  }
}
// NinjaOne sits behind Cloudflare and answers 522/524 (origin unreachable /
// origin timeout) now and then - twice in a row on ticket #22523's approved
// script run (2026-09-22), which then had to be held for a human. Retry
// briefly: any GET on a 5xx; a POST only on 502/503/522, where Cloudflare
// never got the request to the app (a 524 means the app may already have
// acted on it, so a POST is not repeated then).
const RETRY_GET = new Set([500, 502, 503, 504, 522, 524]);
const RETRY_POST = new Set([502, 503, 522]);
async function fetchWithRetry(input: string, init: RequestInit, retryOn: Set<number>, attempts = 3): Promise<Response> {
  let res = await fetch(input, init);
  for (let i = 1; i < attempts && retryOn.has(res.status); i++) {
    await sleep(3000 * i);
    res = await fetch(input, init);
  }
  return res;
}
// Every API call goes through here. A 401 means the token was rejected: drop
// it, refresh once, retry once - no loop. Skipped when the rejected token was
// minted under a minute ago: that 401 isn't a stale token, and refreshing
// again would only burn a KV write per request.
async function authedFetch(env: Env, url: string, init: RequestInit, retryOn?: Set<number>): Promise<Response> {
  const send = (token: string) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const req = { ...init, headers };
    return retryOn ? fetchWithRetry(url, req, retryOn) : fetch(url, req);
  };
  const token = await getToken(env);
  const res = await send(token);
  if (res.status !== 401) return res;
  if (cachedToken?.token === token && Date.now() - cachedToken.minted < 60000) return res;
  console.warn("ninja api 401: invalidating the cached token and refreshing once");
  if (cachedToken?.token === token) cachedToken = null;
  return send(await getToken(env, true, token));
}

async function ninjaGet(env: Env, path: string, params?: Record<string, string>): Promise<unknown> {
  const url = new URL(`${env.NINJA_BASE_URL}/v2${path}`);
  if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await authedFetch(env, url.toString(), {}, RETRY_GET);
  if (!res.ok) throw new Error(`GET /v2${path} failed (${res.status}): ${await res.text()}`);
  return res.json();
}

async function ninjaPost(env: Env, path: string, body?: unknown): Promise<unknown> {
  const res = await authedFetch(env, `${env.NINJA_BASE_URL}/v2${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }, RETRY_POST);
  if (!res.ok) throw new Error(`POST /v2${path} failed (${res.status}): ${await res.text()}`);
  return res.status === 204 ? { success: true } : res.json();
}

async function ninjaPut(env: Env, path: string, body?: unknown): Promise<unknown> {
  const res = await authedFetch(env, `${env.NINJA_BASE_URL}/v2${path}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`PUT /v2${path} failed (${res.status}): ${await res.text()}`);
  return res.status === 204 ? { success: true } : res.json();
}

async function ninjaPatch(env: Env, path: string, body?: unknown): Promise<unknown> {
  const res = await authedFetch(env, `${env.NINJA_BASE_URL}/v2${path}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`PATCH /v2${path} failed (${res.status}): ${await res.text()}`);
  return res.status === 204 ? { success: true } : res.json();
}

async function ninjaDelete(env: Env, path: string): Promise<unknown> {
  const res = await authedFetch(env, `${env.NINJA_BASE_URL}/v2${path}`, { method: "DELETE" });
  if (!res.ok) throw new Error(`DELETE /v2${path} failed (${res.status}): ${await res.text()}`);
  return { success: true };
}

const TOOLS = [
  // Healthcheck
  { name: "healthcheck", description: "Test connectivity to NinjaOne and verify credentials", inputSchema: { type: "object", properties: {} } },

  // Organizations
  { name: "list_organizations", description: "List all organizations/clients in NinjaOne", inputSchema: { type: "object", properties: { pageSize: { type: "number", description: "Results per page (default 50)" }, after: { type: "number", description: "Pagination cursor - last org ID" } } } },
  { name: "get_organization", description: "Get full details of a single organization by ID", inputSchema: { type: "object", properties: { org_id: { type: "number" } }, required: ["org_id"] } },
  { name: "create_organization", description: "Create a new organization/client in NinjaOne", inputSchema: { type: "object", properties: { name: { type: "string", description: "Organization name" }, description: { type: "string" }, nodeApprovalMode: { type: "string", description: "AUTOMATIC, MANUAL, or REJECT (default AUTOMATIC)" } }, required: ["name"] } },
  { name: "update_organization", description: "Update an organization's name, description, or settings", inputSchema: { type: "object", properties: { org_id: { type: "number" }, name: { type: "string" }, description: { type: "string" }, nodeApprovalMode: { type: "string" } }, required: ["org_id"] } },
  { name: "list_org_locations", description: "List locations/sites for an organization", inputSchema: { type: "object", properties: { org_id: { type: "number" } }, required: ["org_id"] } },
  { name: "create_org_location", description: "Create a new location/site for an organization", inputSchema: { type: "object", properties: { org_id: { type: "number" }, name: { type: "string", description: "Location name" }, address: { type: "string" }, city: { type: "string" }, state: { type: "string" }, zipCode: { type: "string" } }, required: ["org_id", "name"] } },
  { name: "list_org_devices", description: "List all devices for a specific organization", inputSchema: { type: "object", properties: { org_id: { type: "number" }, pageSize: { type: "number" } }, required: ["org_id"] } },
  { name: "list_org_contacts", description: "List end-user contacts for an organization", inputSchema: { type: "object", properties: { org_id: { type: "number" } }, required: ["org_id"] } },
  { name: "list_org_policies", description: "List policies assigned to an organization", inputSchema: { type: "object", properties: { org_id: { type: "number" } }, required: ["org_id"] } },

  // Devices
  { name: "list_devices", description: "List all managed devices across all organizations", inputSchema: { type: "object", properties: { pageSize: { type: "number", description: "Results per page (default 50)" }, after: { type: "number", description: "Pagination cursor" }, org_id: { type: "number", description: "Filter by organization ID" } } } },
  { name: "list_devices_detailed", description: "List devices with full hardware and software details", inputSchema: { type: "object", properties: { pageSize: { type: "number", description: "Results per page (default 25)" }, after: { type: "number" }, org_id: { type: "number" } } } },
  { name: "get_device", description: "Get full details of a single device by ID, including its warranty (warranty_summary: start/end as ISO dates, expired flag, days_remaining - from NinjaOne's manufacturer warranty lookup, requested with expand=warranty; raw epoch-seconds block is under references.warranty). Check here first for 'is this under warranty'; get_device_custom_fields is for org-defined asset fields, not warranty", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },
  { name: "update_device", description: "Update a device's display name, description, or assigned user", inputSchema: { type: "object", properties: { device_id: { type: "number" }, displayName: { type: "string" }, description: { type: "string" }, userData: { type: "object", description: "Custom field values" } }, required: ["device_id"] } },
  { name: "get_device_custom_fields", description: "Get a device's custom field values (both NinjaOne's own built-in fields like warranty/purchase tracking and any org-defined WYSIWYG fields) - this is where asset-tracking data like warranty expiration or purchase date usually lives, NOT in get_device's plain hardware/system block. Pairs with update_device's userData parameter, which writes these same fields.", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },
  { name: "get_device_os_info", description: "Get OS details and last logged-on user for a device", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },
  { name: "get_device_disks", description: "Get disk/storage information for a device", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },
  { name: "get_device_network_interfaces", description: "Get network interface and IP address information for a device", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },
  { name: "get_device_software", description: "Installed software on a device: name, version, publisher and install date for every program. Pass name_contains (e.g. \"wrike\") to get only matching programs. Pass full: true for NinjaOne's raw rows (install location, size, product code).", inputSchema: { type: "object", properties: { device_id: { type: "number" }, name_contains: { type: "string", description: "Only programs whose name contains this text (case-insensitive)" }, full: { type: "boolean" } }, required: ["device_id"] } },
  { name: "get_device_processors", description: "Get CPU/processor details for a device", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },
  { name: "get_device_volumes", description: "Get disk volume and free space details for a device", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },
  { name: "get_device_windows_services", description: "Get Windows services and their status for a device", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },

  // Device Actions (Write)
  { name: "reboot_device", description: "Reboot a managed device", inputSchema: { type: "object", properties: { device_id: { type: "number" }, mode: { type: "string", description: "NORMAL or FORCED (default NORMAL)" } }, required: ["device_id"] } },
  { name: "run_script_on_device", description: "Run an automation script on a device by script ID. IMPORTANT: this only QUEUES the script - POST /device/{id}/script/run is fire-and-forget, the device picks it up on its next check-in and this call's response never contains the script's actual output, no matter how long you wait after calling it. For a script whose result you need to read back in the same investigation (e.g. a diagnostic that writes JSON to the device's activity log), use run_script_and_wait instead - it queues the same way but polls for you and returns the real result (or an honest 'not done yet' signal) in one call.", inputSchema: { type: "object", properties: { device_id: { type: "number" }, script_id: { type: "number", description: "Script ID from list_automation_scripts" }, script_uid: { type: "string", description: "Instead of script_id: the automation's uid (GUID), for 'Install Application' automations, which NinjaOne's API does not list under list_automation_scripts. The remediation whitelist entry carries it as script_uid." }, runAs: { type: "string", description: "'system' (default, the built-in SYSTEM account) or a NinjaOne credential name / role id (e.g. LOGGED_IN_USER) exactly as NinjaOne knows it" }, parameters: { type: "object", description: "Script parameter key-value pairs" } }, required: ["device_id"] } },
  { name: "run_script_and_wait", description: "Run a script on a device and poll for its completed result, for a diagnostic script whose output you actually need to read (e.g. a speed test that writes its result to the device's activity log) - not for a fix-and-move-on script where nothing needs reading back (use run_script_on_device for those; polling adds real wall-clock delay for no benefit there). Queues via the same POST /device/{id}/script/run as run_script_on_device, then polls GET /device/{id}/activities (activityType SCRIPT) every 5 seconds, looking for a new activity timestamped after the script was queued, until maxWaitSeconds elapses. Returns {completed: true, activity: {...}} with the full matched activity object (read whatever fields it actually contains - NinjaOne's own SCRIPT activity schema, e.g. status/activityResult/data, isn't fully pinned down here, so no field is silently dropped or over-parsed) if found in time, or {completed: false, message: ...} if not - a device that's offline or on a slow check-in interval can legitimately take longer than any reasonable wait budget, and that's a real, expected outcome to report honestly, not an error to retry blindly. Cloudflare's own request wall-clock limit is an unverified assumption here (not confirmed against this deployment's actual plan) - if calls consistently time out or error before maxWaitSeconds is reached, that's this limit being hit in practice, not a bug in the polling logic; lower maxWaitSeconds or fall back to run_script_on_device + a later separate list_device_activities check instead.", inputSchema: { type: "object", properties: { device_id: { type: "number" }, script_id: { type: "number", description: "Script ID from list_automation_scripts" }, script_uid: { type: "string", description: "Instead of script_id: the automation's uid (GUID) for an 'Install Application' automation (not listed by list_automation_scripts; the whitelist entry carries it as script_uid). The wait then matches the ACTION activity whose sourceConfigUid equals this uid." }, runAs: { type: "string", description: "'system' (default, the built-in SYSTEM account) or a NinjaOne credential name / role id (e.g. LOGGED_IN_USER) exactly as NinjaOne knows it" }, parameters: { type: "object", description: "Script parameter key-value pairs" }, maxWaitSeconds: { type: "number", description: "How long to poll before giving up and returning completed:false (default 60, capped at 120 - kept conservative pending real confirmation of how long a single call here can safely run)." } }, required: ["device_id"] } },
  { name: "set_device_maintenance", description: "Put a device in maintenance mode for a specified duration", inputSchema: { type: "object", properties: { device_id: { type: "number" }, start: { type: "string", description: "Start datetime ISO e.g. 2026-05-22T18:00:00Z (omit for now)" }, end: { type: "string", description: "End datetime ISO e.g. 2026-05-22T20:00:00Z" }, disabledFeatures: { type: "array", items: { type: "string" }, description: "Features to disable: ALERTS, PATCHING, AVSCANS, TASKS (omit for all)" } }, required: ["device_id", "end"] } },
  { name: "end_device_maintenance", description: "Cancel/end maintenance mode on a device immediately", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },
  { name: "get_device_maintenance", description: "Get current maintenance window status for a device", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },
  { name: "approve_device", description: "Approve a pending device for monitoring and management", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },
  { name: "reject_device", description: "Reject a pending device", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },

  // Alerts
  { name: "list_alerts", description: "List all active alerts across all devices", inputSchema: { type: "object", properties: { sourceType: { type: "string", description: "CONDITION, PATCH, ANTIVIRUS, etc." }, lang: { type: "string", description: "Language for messages (default en)" } } } },
  { name: "list_device_alerts", description: "List active alerts for a specific device", inputSchema: { type: "object", properties: { device_id: { type: "number" }, lang: { type: "string" } }, required: ["device_id"] } },
  { name: "acknowledge_alert", description: "Acknowledge an active alert by alert UID", inputSchema: { type: "object", properties: { alert_uid: { type: "string", description: "Alert UID from list_alerts" } }, required: ["alert_uid"] } },
  { name: "resolve_alert", description: "Resolve an active alert by alert UID", inputSchema: { type: "object", properties: { alert_uid: { type: "string", description: "Alert UID from list_alerts" } }, required: ["alert_uid"] } },

  // Patch Management
  { name: "get_device_os_patches", description: "Get OS patches for a device filtered by status", inputSchema: { type: "object", properties: { device_id: { type: "number" }, status: { type: "string", description: "PENDING, FAILED, REJECTED, APPROVED, INSTALLED" } }, required: ["device_id"] } },
  { name: "get_device_software_patches", description: "Get third-party software patches for a device", inputSchema: { type: "object", properties: { device_id: { type: "number" }, status: { type: "string", description: "PENDING, FAILED, REJECTED, APPROVED, INSTALLED" } }, required: ["device_id"] } },
  { name: "query_os_patches", description: "Query OS patch status across all devices", inputSchema: { type: "object", properties: { status: { type: "string", description: "PENDING, FAILED, REJECTED, APPROVED, INSTALLED" }, type: { type: "string" }, pageSize: { type: "number", description: "Default 50" } } } },
  { name: "query_software_patches", description: "Query third-party software patch status across all devices", inputSchema: { type: "object", properties: { status: { type: "string" }, productIdentifier: { type: "string", description: "Filter by software product name" }, pageSize: { type: "number", description: "Default 50" } } } },
  { name: "approve_os_patch", description: "Approve an OS patch for a device", inputSchema: { type: "object", properties: { device_id: { type: "number" }, patch_id: { type: "number", description: "Patch ID from get_device_os_patches" } }, required: ["device_id", "patch_id"] } },
  { name: "reject_os_patch", description: "Reject an OS patch for a device", inputSchema: { type: "object", properties: { device_id: { type: "number" }, patch_id: { type: "number", description: "Patch ID from get_device_os_patches" } }, required: ["device_id", "patch_id"] } },

  // Activities
  { name: "list_activities", description: "List recent activities and audit log entries", inputSchema: { type: "object", properties: { pageSize: { type: "number", description: "Default 50" }, activityType: { type: "string", description: "CONDITION, ACTIONSET, SYSTEM, USER" }, after: { type: "number" }, startTime: { type: "number", description: "Unix timestamp" }, endTime: { type: "number", description: "Unix timestamp" } } } },
  { name: "list_device_activities", description: "List recent activities for a specific device", inputSchema: { type: "object", properties: { device_id: { type: "number" }, pageSize: { type: "number", description: "Default 50" }, activityType: { type: "string" } }, required: ["device_id"] } },

  // Software / Inventory
  { name: "query_software_inventory", description: "Query installed software across all managed devices", inputSchema: { type: "object", properties: { name: { type: "string", description: "Filter by software name" }, pageSize: { type: "number", description: "Default 50" } } } },

  // Policies
  { name: "list_policies", description: "List all policies in NinjaOne", inputSchema: { type: "object", properties: {} } },

  // Automation Scripts
  { name: "list_automation_scripts", description: "List the automation scripts available in NinjaOne: id, name, language, operating systems and a short description for each. Pass name_contains to narrow it (e.g. \"VPN Configuration\"). Pass full: true for NinjaOne's raw rows (parameters, variables).", inputSchema: { type: "object", properties: { name_contains: { type: "string" }, full: { type: "boolean" } } } },
  { name: "ninja_api_get", description: "Read-only escape hatch: GET any NinjaOne API v2 path (e.g. '/automation/scripts', '/device/671/activities') with optional query params, for data no dedicated tool covers. GET only - it cannot change anything. Not part of the Help Desk agent's allowlist; for humans and discovery.", inputSchema: { type: "object", properties: { path: { type: "string", description: "Path under /v2, starting with '/'" }, params: { type: "object", additionalProperties: { type: "string" }, description: "Query string parameters" } }, required: ["path"] } },

  // Users
  { name: "list_users", description: "List NinjaOne technician/user accounts", inputSchema: { type: "object", properties: {} } },

  // Device Groups
  { name: "list_device_groups", description: "List device groups/filters in NinjaOne", inputSchema: { type: "object", properties: {} } },

  // Antivirus / Security
  { name: "list_device_antivirus_status", description: "Get antivirus status and threats for a device", inputSchema: { type: "object", properties: { device_id: { type: "number" } }, required: ["device_id"] } },
  { name: "query_antivirus_threats", description: "Query antivirus threats detected across all devices", inputSchema: { type: "object", properties: { pageSize: { type: "number", description: "Default 50" } } } },

  // Backup
  { name: "query_backup_jobs", description: "NinjaOne's OWN backup jobs across all devices. Altec's client backups are in Acronis, not here: an empty result says nothing about whether a client is backed up - use the Acronis connector's get_backup_status for that", inputSchema: { type: "object", properties: { status: { type: "string", description: "SUCCEEDED, FAILED, RUNNING" }, pageSize: { type: "number", description: "Default 50" } } } },

  // Ticketing
  { name: "list_tickets", description: "List NinjaOne tickets/alerts with optional filters", inputSchema: { type: "object", properties: { status: { type: "string", description: "OPEN, CLOSED, PAUSED" }, org_id: { type: "number", description: "Filter by organization" }, pageSize: { type: "number", description: "Default 50" } } } },
  { name: "get_ticket", description: "Get full details of a single NinjaOne ticket", inputSchema: { type: "object", properties: { ticket_id: { type: "number" } }, required: ["ticket_id"] } },
  { name: "create_ticket", description: "Create a new NinjaOne ticket", inputSchema: { type: "object", properties: { subject: { type: "string" }, description: { type: "string" }, org_id: { type: "number", description: "Organization ID" }, device_id: { type: "number", description: "Associated device ID" }, priority: { type: "string", description: "NONE, LOW, MEDIUM, HIGH, URGENT" }, severity: { type: "string", description: "NONE, MINOR, MODERATE, MAJOR, CRITICAL" } }, required: ["subject"] } },
  { name: "update_ticket", description: "Update a NinjaOne ticket status, priority, or assignee", inputSchema: { type: "object", properties: { ticket_id: { type: "number" }, status: { type: "string", description: "OPEN, CLOSED, PAUSED" }, priority: { type: "string" }, assignedAppUserId: { type: "number", description: "Technician ID to assign" } }, required: ["ticket_id"] } },
];

// 2026-11-19: calls were reaching the vendor with a missing ID ("GET /v2/device/undefined", "GET /Users/undefined").
// A required argument that is absent is refused here, by name, before anything is sent.
function missingRequired(name: string, args: Record<string, unknown>): string | null {
  const tool = (TOOLS as any[]).find((t) => t.name === name);
  const required: string[] = tool?.inputSchema?.required ?? [];
  const missing = required.filter((k) => args[k] === undefined || args[k] === null || args[k] === "" || (typeof args[k] === "number" && Number.isNaN(args[k])));
  return missing.length ? `${name} was called without ${missing.map((k) => `\`${k}\``).join(", ")}. Nothing was sent. Call it again with ${missing.length > 1 ? "those arguments" : "that argument"} (this tool takes: ${Object.keys(tool?.inputSchema?.properties ?? {}).join(", ")}).` : null;
}

async function runTool(name: string, args: Record<string, unknown>, env: Env): Promise<string> {
  { const refused = missingRequired(name, args); if (refused) throw new Error(refused); }
  switch (name) {
    case "healthcheck": { const data = await ninjaGet(env, "/organizations", { pageSize: "1" }); return `Connected OK to ${env.NINJA_BASE_URL}. Response: ${JSON.stringify(data).substring(0, 150)}`; }

    // Organizations
    case "list_organizations": { const p: Record<string, string> = { pageSize: String(args.pageSize ?? 50) }; if (args.after) p.after = String(args.after); return JSON.stringify(await ninjaGet(env, "/organizations", p), null, 2); }
    case "get_organization": return JSON.stringify(await ninjaGet(env, `/organizations/${args.org_id}`), null, 2);
    case "create_organization": return JSON.stringify(await ninjaPost(env, "/organizations", { name: args.name, description: args.description ?? "", nodeApprovalMode: args.nodeApprovalMode ?? "AUTOMATIC" }), null, 2);
    case "update_organization": { const body: Record<string, unknown> = {}; if (args.name) body.name = args.name; if (args.description !== undefined) body.description = args.description; if (args.nodeApprovalMode) body.nodeApprovalMode = args.nodeApprovalMode; return JSON.stringify(await ninjaPatch(env, `/organizations/${args.org_id}`, body), null, 2); }
    case "list_org_locations": return JSON.stringify(await ninjaGet(env, `/organization/${args.org_id}/locations`), null, 2);
    case "create_org_location": { const body: Record<string, unknown> = { name: args.name }; if (args.address) body.address = args.address; if (args.city) body.city = args.city; if (args.state) body.state = args.state; if (args.zipCode) body.zipCode = args.zipCode; return JSON.stringify(await ninjaPost(env, `/organization/${args.org_id}/locations`, body), null, 2); }
    case "list_org_devices": { const p: Record<string, string> = { pageSize: String(args.pageSize ?? 50) }; return JSON.stringify(await ninjaGet(env, `/organization/${args.org_id}/devices`, p), null, 2); }
    case "list_org_contacts": return JSON.stringify(await ninjaGet(env, `/organization/${args.org_id}/end-users`), null, 2);
    case "list_org_policies": return JSON.stringify(await ninjaGet(env, `/organization/${args.org_id}/policies`), null, 2);

    // Devices (Read)
    case "list_devices": { const p: Record<string, string> = { pageSize: String(args.pageSize ?? 50) }; if (args.after) p.after = String(args.after); if (args.org_id) p.org = String(args.org_id); return JSON.stringify(await ninjaGet(env, "/devices", p), null, 2); }
    case "list_devices_detailed": { const p: Record<string, string> = { pageSize: String(args.pageSize ?? 25) }; if (args.after) p.after = String(args.after); if (args.org_id) p.org = String(args.org_id); return JSON.stringify(await ninjaGet(env, "/devices-detailed", p), null, 2); }
    case "get_device": {
      // expand=warranty: NinjaOne omits the warranty block unless asked - the UI
      // shows it, the plain GET does not (found via ticket #22114's replay). It
      // comes back as references.warranty {startDate, endDate,
      // manufacturerFulfillmentDate} in epoch SECONDS; warranty_summary spells
      // the same thing out in ISO dates plus an expired flag so nothing
      // downstream has to convert epochs by hand.
      const device = (await ninjaGet(env, `/device/${args.device_id}`, { expand: "warranty" })) as Record<string, any>;
      const w = device?.references?.warranty;
      if (w && (w.startDate || w.endDate)) {
        const iso = (sec: unknown) => (typeof sec === "number" ? new Date(sec * 1000).toISOString().slice(0, 10) : null);
        const endMs = typeof w.endDate === "number" ? w.endDate * 1000 : null;
        device.warranty_summary = {
          start: iso(w.startDate),
          end: iso(w.endDate),
          expired: endMs !== null ? endMs < Date.now() : null,
          days_remaining: endMs !== null ? Math.floor((endMs - Date.now()) / 86400000) : null,
          source: "NinjaOne manufacturer warranty lookup (expand=warranty)",
        };
      } else {
        device.warranty_summary = { start: null, end: null, expired: null, days_remaining: null, source: "NinjaOne has no warranty record for this device" };
      }
      return JSON.stringify(device, null, 2);
    }
    case "update_device": { const body: Record<string, unknown> = {}; if (args.displayName) body.displayName = args.displayName; if (args.description) body.description = args.description; if (args.userData) body.userData = args.userData; return JSON.stringify(await ninjaPatch(env, `/device/${args.device_id}`, body), null, 2); }
    case "get_device_custom_fields": return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/custom-fields`), null, 2);
    case "get_device_os_info": return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/os`), null, 2);
    case "get_device_disks": return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/disks`), null, 2);
    case "get_device_network_interfaces": return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/network-interfaces`), null, 2);
    case "get_device_software": {
      // 2026-11-13: about 51,000 characters per device, usually read to answer "is X installed, which version".
      // Trimmed to name/version/publisher/install date, optionally only names containing name_contains;
      // full: true returns NinjaOne's raw rows.
      const raw = await ninjaGet(env, `/device/${args.device_id}/software`);
      if (args.full === true || !Array.isArray(raw) || !raw.some((x: any) => x && typeof x.name === "string")) return JSON.stringify(raw, null, 2);
      const want = String(args.name_contains ?? "").trim().toLowerCase();
      const rows = raw.filter((x: any) => !want || String(x?.name ?? "").toLowerCase().includes(want))
        .map((x: any) => ({ name: x.name ?? null, version: x.version ?? null, publisher: x.publisher ?? null, installDate: x.installDate ?? null }));
      return JSON.stringify({ device_id: args.device_id, installed_count: raw.length, returned: rows.length, name_contains: want || null, software: rows });
    }
    case "get_device_processors": return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/processors`), null, 2);
    case "get_device_volumes": return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/volumes`), null, 2);
    case "get_device_windows_services": return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/windows-services`), null, 2);

    // Device Actions (Write)
    case "reboot_device": return JSON.stringify(await ninjaPost(env, `/device/${args.device_id}/reboot/${args.mode ?? "NORMAL"}`), null, 2);
    case "run_script_on_device": return JSON.stringify(await runScriptPost(env, args), null, 2);
    case "run_script_and_wait": {
      const queuedAtSec = Math.floor(Date.now() / 1000);
      const uid = args.script_uid ? String(args.script_uid) : null;
      await runScriptPost(env, args);
      const maxWaitMs = Math.min(Number(args.maxWaitSeconds ?? 60), 120) * 1000;
      const pollIntervalMs = 5000;
      const deadline = Date.now() + maxWaitMs;
      // First poll immediately after a short settle delay, then every pollIntervalMs -
      // no point burning the very first interval waiting before checking at all.
      await sleep(2000);
      while (true) {
        // An installer automation (run by uid) shows up as ACTION activities
        // (sourceConfigUid = the uid; STARTED then COMPLETED with activityResult),
        // not SCRIPT ones - so poll unfiltered and match on the uid + COMPLETED.
        // A script run is logged as ACTIONSET START_REQUESTED then ACTION
        // STARTED / COMPLETED (activityResult SUCCESS|FAILURE) - there is no
        // "SCRIPT" activityType, and asking for one 500s (InvalidFilterException,
        // first real run 2026-09-22). Poll unfiltered and match the COMPLETED
        // ACTION after the queue time (by sourceConfigUid when run by uid).
        const activitiesResp = await ninjaGet(env, `/device/${args.device_id}/activities`, { pageSize: "25" }) as any;
        const list0: any[] = activitiesResp.activities || (Array.isArray(activitiesResp) ? activitiesResp : []);
        const list: any[] = list0.filter((a) => String(a.activityType ?? "") === "ACTION" && String(a.statusCode ?? "") === "COMPLETED" && (!uid || String(a.sourceConfigUid ?? "") === uid));
        // activityTime is Unix seconds (matches every other timestamp field this
        // Worker already reads, e.g. device.created/lastContact) - a small 5s
        // buffer before queuedAtSec guards against clock skew between this
        // Worker and NinjaOne's own servers, same reasoning as elsewhere in
        // this file's timestamp handling.
        const match = list.find((a) => Number(a.activityTime ?? 0) >= queuedAtSec - 5);
        if (match) return JSON.stringify({ completed: true, activity: match }, null, 2);
        if (Date.now() >= deadline) {
          return JSON.stringify({
            completed: false,
            message: `Script queued but no COMPLETED ACTION activity${uid ? " (uid " + uid + ")" : ""} appeared within ${Math.round(maxWaitMs / 1000)}s - the device may be offline, on a slow check-in interval, or the activity log simply hasn't caught up yet. Not an error: call list_device_activities again later (a future ticket cycle, or after other investigation this same turn) rather than treating this as a failed test.`,
          }, null, 2);
        }
        await sleep(pollIntervalMs);
      }
    }
    case "set_device_maintenance": { const body: Record<string, unknown> = { end: args.end }; if (args.start) body.start = args.start; if (args.disabledFeatures) body.disabledFeatures = args.disabledFeatures; return JSON.stringify(await ninjaPut(env, `/device/${args.device_id}/maintenance`, body), null, 2); }
    case "end_device_maintenance": return JSON.stringify(await ninjaDelete(env, `/device/${args.device_id}/maintenance`), null, 2);
    case "get_device_maintenance": return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/maintenance`), null, 2);
    case "approve_device": return JSON.stringify(await ninjaPost(env, `/device/${args.device_id}/approval/APPROVE`), null, 2);
    case "reject_device": return JSON.stringify(await ninjaPost(env, `/device/${args.device_id}/approval/REJECT`), null, 2);

    // Alerts
    case "list_alerts": { const p: Record<string, string> = { lang: String(args.lang ?? "en") }; if (args.sourceType) p.sourceType = String(args.sourceType); return JSON.stringify(await ninjaGet(env, "/alerts", p), null, 2); }
    case "list_device_alerts": return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/alerts`, { lang: String(args.lang ?? "en") }), null, 2);
    case "acknowledge_alert": return JSON.stringify(await ninjaPost(env, `/alert/${args.alert_uid}/acknowledge`), null, 2);
    case "resolve_alert": return JSON.stringify(await ninjaDelete(env, `/alert/${args.alert_uid}`), null, 2);

    // Patch Management
    case "get_device_os_patches": { const p: Record<string, string> = {}; if (args.status) p.status = String(args.status); return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/os-patches`, p), null, 2); }
    case "get_device_software_patches": { const p: Record<string, string> = {}; if (args.status) p.status = String(args.status); return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/software-patches`, p), null, 2); }
    case "query_os_patches": { const p: Record<string, string> = { pageSize: String(args.pageSize ?? 50) }; if (args.status) p.status = String(args.status); if (args.type) p.type = String(args.type); return JSON.stringify(await ninjaGet(env, "/queries/os-patches", p), null, 2); }
    case "query_software_patches": { const p: Record<string, string> = { pageSize: String(args.pageSize ?? 50) }; if (args.status) p.status = String(args.status); if (args.productIdentifier) p.productIdentifier = String(args.productIdentifier); return JSON.stringify(await ninjaGet(env, "/queries/software-patches", p), null, 2); }
    case "approve_os_patch": return JSON.stringify(await ninjaPost(env, `/device/${args.device_id}/os-patches/${args.patch_id}/approve`), null, 2);
    case "reject_os_patch": return JSON.stringify(await ninjaPost(env, `/device/${args.device_id}/os-patches/${args.patch_id}/reject`), null, 2);

    // Activities
    case "list_activities": { const p: Record<string, string> = { pageSize: String(args.pageSize ?? 50) }; if (args.activityType) p.activityType = String(args.activityType); if (args.after) p.after = String(args.after); if (args.startTime) p.startTime = String(args.startTime); if (args.endTime) p.endTime = String(args.endTime); return JSON.stringify(await ninjaGet(env, "/activities", p), null, 2); }
    case "list_device_activities": { const p: Record<string, string> = { pageSize: String(args.pageSize ?? 50) }; if (args.activityType) p.activityType = String(args.activityType); return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/activities`, p), null, 2); }

    // Software / Inventory
    case "query_software_inventory": { const p: Record<string, string> = { pageSize: String(args.pageSize ?? 50) }; if (args.name) p.name = String(args.name); return JSON.stringify(await ninjaGet(env, "/queries/software", p), null, 2); }

    // Policies / Scripts / Users / Groups
    case "list_policies": return JSON.stringify(await ninjaGet(env, "/policies"), null, 2);
    case "list_automation_scripts": {
      // 2026-11-13: the raw list was over the caller's 60,000-character limit, so its end was cut off and a script
      // near the end could not be found by name. Trimmed to what is needed to pick and run one; full: true is raw.
      const raw = await ninjaGet(env, "/automation/scripts");
      if (args.full === true || !Array.isArray(raw) || !raw.some((x: any) => x && typeof x.name === "string")) return JSON.stringify(raw, null, 2);
      const want = String(args.name_contains ?? "").trim().toLowerCase();
      return JSON.stringify(raw.filter((x: any) => !want || String(x?.name ?? "").toLowerCase().includes(want)).map((x: any) => {
        const row: Record<string, unknown> = { id: x.id ?? null, name: x.name ?? null };
        if (x.language) row.language = x.language;
        if (x.operatingSystems) row.operatingSystems = x.operatingSystems;
        if (x.active === false) row.active = false;
        if (typeof x.description === "string" && x.description.trim()) row.description = x.description.trim().slice(0, 160);
        return row;
      }));
    }
    case "ninja_api_get": {
      const path = String(args.path ?? "");
      if (!path.startsWith("/") || path.includes("..")) throw new Error("ninja_api_get: path must start with '/' and contain no '..'.");
      const params = (args.params && typeof args.params === "object") ? Object.fromEntries(Object.entries(args.params as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined;
      const text = JSON.stringify(await ninjaGet(env, path, params), null, 2);
      return text.length > 60000 ? text.slice(0, 60000) + "\n... [truncated]" : text;
    }
    case "list_users": return JSON.stringify(await ninjaGet(env, "/users"), null, 2);
    case "list_device_groups": return JSON.stringify(await ninjaGet(env, "/device-groups"), null, 2);

    // Antivirus / Security
    case "list_device_antivirus_status": return JSON.stringify(await ninjaGet(env, `/device/${args.device_id}/antivirus-status`), null, 2);
    case "query_antivirus_threats": return JSON.stringify(await ninjaGet(env, "/queries/antivirus-threats", { pageSize: String(args.pageSize ?? 50) }), null, 2);

    // Backup
    case "query_backup_jobs": { const p: Record<string, string> = { pageSize: String(args.pageSize ?? 50) }; if (args.status) p.status = String(args.status); return JSON.stringify(await ninjaGet(env, "/backup/jobs", p), null, 2); }  // 2026-12-17 (#25592): "/queries/backup-jobs" does not exist (404)

    // Ticketing
    case "list_tickets": { const p: Record<string, string> = { pageSize: String(args.pageSize ?? 50) }; if (args.status) p.status = String(args.status); if (args.org_id) p.clientId = String(args.org_id); return JSON.stringify(await ninjaGet(env, "/ticketing/ticket", p), null, 2); }
    case "get_ticket": return JSON.stringify(await ninjaGet(env, `/ticketing/ticket/${args.ticket_id}`), null, 2);
    case "create_ticket": { const body: Record<string, unknown> = { subject: args.subject }; if (args.description) body.description = args.description; if (args.org_id) body.clientId = args.org_id; if (args.device_id) body.nodeId = args.device_id; if (args.priority) body.priority = args.priority; if (args.severity) body.severity = args.severity; return JSON.stringify(await ninjaPost(env, "/ticketing/ticket", body), null, 2); }
    case "update_ticket": { const body: Record<string, unknown> = {}; if (args.status) body.status = args.status; if (args.priority) body.priority = args.priority; if (args.assignedAppUserId) body.assignedAppUserId = args.assignedAppUserId; return JSON.stringify(await ninjaPatch(env, `/ticketing/ticket/${args.ticket_id}`, body), null, 2); }

    default: throw new Error(`Unknown tool: ${name}`);
  }
}

// ============================================================
// Wallboard status route — firewall/router/gateway online-offline
// status, for the wallboard's Network zone (merged there with
// Meraki org health).
//
// Reuses the same /organizations and /devices endpoints your
// list_organizations / list_devices tools already call — filters
// to NMS device classes (firewalls, routers, gateways) and shapes
// into { client, name, role, status, lastContact } per device.
//
// pageSize is set high (1000) to get everything in one call. If
// your device count ever exceeds that, this will silently miss
// devices past the first page — add "after" cursor pagination here
// if that becomes a real concern.
// ============================================================

const NODE_CLASSES = ["NMS_FIREWALL", "NMS_ROUTER", "NMS_PRIVATE_NETWORK_GATEWAY"];
const ROLE_LABELS: Record<string, string> = { NMS_FIREWALL: "Firewall", NMS_ROUTER: "Router", NMS_PRIVATE_NETWORK_GATEWAY: "Gateway" };

const STALE_DAYS = 30;

async function buildNocStatus(env: Env) {
  const orgs = (await ninjaGet(env, "/organizations", { pageSize: "1000" })) as any[];
  const orgNameById = new Map(orgs.map((o) => [o.id, o.name]));

  const devices = (await ninjaGet(env, "/devices", { pageSize: "1000" })) as any[];

  // Stale devices (Roger, 2026-11-19): an offline device whose last contact
  // is more than STALE_DAYS ago is left off the wallboard (shelved or
  // abandoned hardware, not an outage); staleHidden says how many.
  const staleBefore = Date.now() / 1000 - STALE_DAYS * 24 * 3600;
  const tracked = devices.filter((d) => NODE_CLASSES.includes(d.nodeClass));
  const current = tracked.filter((d) => !(d.offline && d.lastContact && d.lastContact < staleBefore));

  const filtered = current
    .map((d) => ({
      id: d.id,
      client: orgNameById.get(d.organizationId) || `Org ${d.organizationId}`,
      name: d.displayName || d.systemName || `Device ${d.id}`,
      role: ROLE_LABELS[d.nodeClass] || d.nodeClass,
      status: d.offline ? "offline" : "online",
      lastContact: d.lastContact ? new Date(d.lastContact * 1000).toISOString() : new Date().toISOString(),
    }));

  return { updated: new Date().toISOString(), devices: filtered, staleHidden: tracked.length - current.length, staleDays: STALE_DAYS };
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept" };
const JSON_HEADERS = { ...CORS, "Content-Type": "application/json" };

// Constant-time string compare for the inbound bearer check below (no
// early exit on the first differing byte); a length mismatch is fine to
// short-circuit on.
function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    // Inbound auth (opt-in): once the MCP_AUTH_TOKEN secret is set on this
    // Worker, every route except OPTIONS and /health must carry
    // "Authorization: Bearer <that token>" - the same header the MCP client
    // registrations already send. Unset = unchanged behavior, so this code
    // deploys safely ahead of the secret. Real finding: every Worker in this
    // repo answered tools/list - and therefore every write tool - to a bare,
    // credential-less request on its public workers.dev URL, while the client
    // side had been sending a Bearer token all along that nothing ever
    // checked.
    // Read-only wallboard routes stay open (Roger, 2026-09-25, "option 1"):
    // GET/HEAD on /health, /status and /licenses, which the wallboard
    // (rafouche/Dashboard, a static page) polls without a token. Every tool
    // and pipeline route needs the token once MCP_AUTH_TOKEN is set.
    // The NinjaOne sign-in routes are hit by a technician's browser, which
    // cannot send the token; /oauth/callback is protected by its own
    // one-time state cookie, /oauth/start only redirects to NinjaOne's login,
    // and /oauth/status reports whether a sign-in is stored (no secrets).
    const publicRead = (request.method === "GET" || request.method === "HEAD") && ["/health", "/status", "/licenses", "/oauth/start", "/oauth/callback", "/oauth/status"].includes(url.pathname);
    if (env.MCP_AUTH_TOKEN && !publicRead) {
      const provided = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
      if (!timingSafeEqual(provided, env.MCP_AUTH_TOKEN)) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { ...JSON_HEADERS, "WWW-Authenticate": "Bearer" } });
      }
    }
    if (url.pathname === "/health") return new Response(JSON.stringify({ status: "ok", instance: env.NINJA_BASE_URL }), { headers: JSON_HEADERS });
    // --- user-context OAuth (see Env comment) ---
    if (url.pathname === "/oauth/start") {
      if (!env.NINJA_TOKENS) return new Response("NINJA_TOKENS KV namespace is not bound on this Worker.", { status: 500 });
      const state = crypto.randomUUID();
      const authorize = new URL(`${env.NINJA_BASE_URL}/ws/oauth/authorize`);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("client_id", env.NINJA_CLIENT_ID);
      authorize.searchParams.set("redirect_uri", redirectUri(env, request));
      authorize.searchParams.set("scope", OAUTH_SCOPES);
      authorize.searchParams.set("state", state);
      return new Response(null, { status: 302, headers: { Location: authorize.toString(), "Set-Cookie": `ninja_oauth_state=${state}; Path=/oauth; HttpOnly; Secure; SameSite=Lax; Max-Age=600` } });
    }
    if (url.pathname === "/oauth/callback") {
      if (!env.NINJA_TOKENS) return new Response("NINJA_TOKENS KV namespace is not bound on this Worker.", { status: 500 });
      const err = url.searchParams.get("error");
      if (err) return new Response(`NinjaOne returned an error: ${err} ${url.searchParams.get("error_description") ?? ""}`, { status: 400 });
      const code = url.searchParams.get("code"); const state = url.searchParams.get("state");
      const cookieState = (request.headers.get("Cookie") || "").split(/;\s*/).map((c) => c.split("=")).find((kv) => kv[0] === "ninja_oauth_state")?.[1];
      if (!code || !state || state !== cookieState) return new Response("Missing or mismatched state - start again at /oauth/start.", { status: 400 });
      try {
        const data = await tokenRequest(env, { grant_type: "authorization_code", code, redirect_uri: redirectUri(env, request) });
        if (!data.refresh_token) return new Response("NinjaOne returned no refresh token - the client app needs the Refresh Token grant and the offline_access scope enabled.", { status: 400 });
        const stored: StoredOAuth = { access_token: data.access_token, expires_at: Date.now() + data.expires_in * 1000, refresh_token: data.refresh_token, obtained_at: Date.now() };
        await env.NINJA_TOKENS.put(KV_KEY, JSON.stringify(stored));
        cachedToken = null;
        return new Response("NinjaOne user-context sign-in complete. This Worker can now run scripts as you. You can close this tab.", { headers: { "Content-Type": "text/plain", "Set-Cookie": "ninja_oauth_state=; Path=/oauth; Max-Age=0" } });
      } catch (e) {
        return new Response(`Code exchange failed: ${(e as Error).message}`, { status: 400 });
      }
    }
    if (url.pathname === "/oauth/status") return new Response(JSON.stringify(await oauthStatus(env), null, 2), { headers: JSON_HEADERS });
    if (url.pathname === "/status") {
      try {
        const status = await buildNocStatus(env);
        return new Response(JSON.stringify(status), { headers: JSON_HEADERS });
      } catch (err) {
        return new Response(JSON.stringify({ error: (err as Error).message }), { status: 502, headers: JSON_HEADERS });
      }
    }
    // Streamable HTTP (MCP 2025-03-26): a server with no event stream of its own answers GET and DELETE on
    // /mcp with 405. The 200 text reply this route used to give was read by the AllieService client as a
    // stream that kept closing, and it retried 3-6 times every cycle (2026-10-26).
    if (url.pathname === "/mcp" && (request.method === "GET" || request.method === "DELETE")) return new Response(null, { status: 405, headers: { Allow: "POST" } });
    if (url.pathname === "/mcp" && request.method === "POST") {
      let body: unknown;
      try { body = await request.json(); } catch { return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }), { status: 400, headers: JSON_HEADERS }); }
      const messages = Array.isArray(body) ? body : [body];
      const responses: unknown[] = [];
      for (const msg of messages as Array<{ jsonrpc: string; id?: unknown; method: string; params?: Record<string, unknown> }>) {
        const { id, method, params } = msg;
        if (id === undefined) continue;
        try {
          if (method === "initialize") responses.push({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "NinjaOne RMM MCP Server", version: "2.0.0" } } });
          else if (method === "tools/list") responses.push({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
          else if (method === "tools/call") { const text = await runTool(params?.name as string, (params?.arguments ?? {}) as Record<string, unknown>, env); responses.push({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } }); }
          else if (method === "ping") responses.push({ jsonrpc: "2.0", id, result: {} });
          else responses.push({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
        } catch (err) { responses.push({ jsonrpc: "2.0", id, error: { code: -32000, message: (err as Error).message } }); }
      }
      const out = responses.length === 0 ? null : responses.length === 1 ? responses[0] : responses;
      if (out === null) return new Response(null, { status: 204, headers: CORS });
      return new Response(JSON.stringify(out), { headers: JSON_HEADERS });
    }
    return new Response("NinjaOne RMM MCP Server v2 - POST /mcp, GET /status, GET /health", { status: 200, headers: CORS });
  },
};
