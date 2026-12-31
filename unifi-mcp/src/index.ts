/**
 * unifi-mcp
 *
 * Same pattern as your other 6 Workers: TOOLS array, runTool switch,
 * stateless /mcp JSON-RPC handler, plus a /status route for the wallboard.
 *
 * Uses UniFi's Site Manager API (cloud, api.ui.com) rather than connecting
 * directly to each client's local controller — right fit for an MSP with
 * many sites, since it doesn't need VPN/direct network access per client.
 *
 * FIXED: buildNetworkStatus previously called /v1/hosts to get host names,
 * then looped /v1/devices per host with a hostIds filter — but /v1/hosts
 * doesn't have a top-level "name" field (it's buried at reportedState.name),
 * so every host's orgName fell through to the "Host {id}" fallback, and
 * something in that chain was failing silently, producing zero usable tiles.
 *
 * Confirmed against a live response: /v1/devices with NO filter already
 * returns everything grouped by host in one call, with a clean top-level
 * hostName and a devices[] array where each device has a plain
 * status: "online"/"offline" field — much simpler than the original
 * per-host-loop design, and no /v1/hosts call needed at all for this route.
 *
 * SECRETS (wrangler secret put):
 *   UNIFI_API_KEY          — the primary account's key (unifi.ui.com -> Settings -> API Keys)
 *   UNIFI_API_KEY_<LABEL>  — optional, one per other UI account (the console owner's own
 *                            key). See "Accounts" below. No code change to add one.
 *
 * CLIENT DEVICES (list_network_sites / list_network_devices / list_clients):
 * these go through UniFi's Cloud Connector, which proxies a request to the
 * console's own local Network Integration API — this works for self-hosted
 * controllers too (e.g. unifi.altecusa.com), not just cloud-hosted consoles,
 * as long as the console is linked to this UI.com account (already true,
 * since list_hosts/list_devices work) and running Network app FW >= 5.0.3.
 * No VPN or separate local credentials needed — same API key, proxied
 * via /v1/connector/consoles/{hostId}/proxy/network/integration{localPath}.
 *
 * Confirmed via UniFi's own OpenAPI schema: client records only carry
 * "uplinkDeviceId" (which device/AP/switch they're connected to) on the
 * WIRED/WIRELESS subtypes — it's not in the base client schema shown on the
 * docs page, and isn't a server-side filterable field, so list_clients
 * resolves it to a friendly device name and filters by device_id itself.
 */

// Just the KV methods used here - this project has no @cloudflare/workers-types.
interface KVNamespace {
  get<T>(key: string, options: { type: "json" }): Promise<T | null>;
  put(key: string, value: string): Promise<void>;
}

export interface Env {
  MCP_AUTH_TOKEN?: string; // optional inbound bearer token - see the check at the top of fetch()
  UNIFI_API_KEY: string;
  UNIFI_STATUS_ALL_ACCOUNTS?: string; // "true" puts the extra accounts' sites on the public /status too
  UNIFI_STALE?: KVNamespace; // last-seen times of offline devices, kept by scheduled() - see "Stale devices"
  [name: string]: unknown; // UNIFI_API_KEY_<LABEL> secrets
}

const UNIFI_BASE = "https://api.ui.com";

// ============================================================
// Accounts: one API key per UI account.
//
// Ubiquiti ties a personal API key to the UI account that made it, and the
// device list only covers consoles where that account is owner or super
// admin. So each other owner's key is added as its own secret,
// UNIFI_API_KEY_<LABEL>, and every list call merges what all keys return.
// Calls about one console try the keys until one is accepted.
//
// Extra keys are used ONLY while MCP_AUTH_TOKEN is set: they reach other
// accounts' networks, so they must never answer a caller without a token.
// ============================================================

const PRIMARY = "primary";
const KEY_NAME = /^UNIFI_API_KEY(?:_([A-Z0-9_]+))?$/;
const MAX_PAGES = 30;

interface Account { label: string; key: string }
interface Meter { calls: number }

function configuredAccounts(env: Env): Account[] {
  const found: Account[] = [];
  for (const name of Object.keys(env)) {
    const match = KEY_NAME.exec(name);
    const value = env[name];
    if (!match || typeof value !== "string" || !value.trim()) continue;
    found.push({ label: match[1] ? match[1].toLowerCase() : PRIMARY, key: value.trim() });
  }
  return found.sort((a, b) => (a.label === PRIMARY ? -1 : b.label === PRIMARY ? 1 : a.label.localeCompare(b.label)));
}

function activeAccounts(env: Env): Account[] {
  const all = configuredAccounts(env);
  const usable = env.MCP_AUTH_TOKEN ? all : all.filter((a) => a.label === PRIMARY);
  if (!usable.length) throw new Error("No usable UniFi API key: set UNIFI_API_KEY (extra UNIFI_API_KEY_<LABEL> keys also need MCP_AUTH_TOKEN).");
  return usable;
}

// /status needs no token (the wallboard polls it), so it shows only the primary account unless told otherwise.
function statusAccounts(env: Env): Account[] {
  const usable = activeAccounts(env);
  return String(env.UNIFI_STATUS_ALL_ACCOUNTS) === "true" ? usable : usable.slice(0, 1);
}

class UniFiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function unifiGet(apiKey: string, path: string, params?: Record<string, string>, meter?: Meter): Promise<unknown> {
  const url = new URL(`${UNIFI_BASE}${path}`);
  if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  if (meter) meter.calls++;
  const res = await fetch(url.toString(), {
    headers: { "X-API-KEY": apiKey, Accept: "application/json" },
  });
  if (!res.ok) throw new UniFiError(`GET ${path} failed (${res.status}): ${await res.text()}`, res.status);
  return res.json();
}

// Follows nextToken: /v1/hosts, /v1/sites and /v1/devices are paged, and one call returns the first page only.
async function listAllPages(apiKey: string, path: string, params?: Record<string, string>, meter?: Meter): Promise<any[]> {
  const items: any[] = [];
  let nextToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = (await unifiGet(apiKey, path, nextToken ? { ...params, nextToken } : params, meter)) as any;
    items.push(...(res.data || []));
    nextToken = res.nextToken || undefined;
    if (!nextToken) return items;
  }
  throw new Error(`GET ${path}: more than ${MAX_PAGES} pages`);
}

interface AccountResult { account: string; count?: number; error?: string }
interface Listing { rows: Array<{ account: string; item: any }>; accounts: AccountResult[]; failed: number }

// One list from every account. A broken key is reported, not fatal, unless every key fails.
async function listAcross(accounts: Account[], path: string, params?: Record<string, string>, meter?: Meter): Promise<Listing> {
  const settled = await Promise.allSettled(accounts.map((a) => listAllPages(a.key, path, params, meter)));
  const listing: Listing = { rows: [], accounts: [], failed: 0 };
  settled.forEach((result, i) => {
    const account = accounts[i].label;
    if (result.status === "fulfilled") {
      listing.accounts.push({ account, count: result.value.length });
      for (const item of result.value) listing.rows.push({ account, item });
    } else {
      listing.failed++;
      listing.accounts.push({ account, error: (result.reason as Error).message.slice(0, 300) });
    }
  });
  if (listing.failed === accounts.length) throw (settled[0] as PromiseRejectedResult).reason;
  return listing;
}

// The same console can be listed by several keys. Keep the entry from the account that owns it.
function mergeHosts(listing: Listing): any[] {
  const byId = new Map<string, any>();
  for (const { account, item } of listing.rows) {
    const seen = byId.get(item.id);
    if (!seen) { byId.set(item.id, { ...item, account, seenBy: [account] }); continue; }
    const seenBy = seen.seenBy.includes(account) ? seen.seenBy : [...seen.seenBy, account];
    byId.set(item.id, item.owner === true && seen.owner !== true ? { ...item, account, seenBy } : { ...seen, seenBy });
  }
  return [...byId.values()];
}

function mergeSites(listing: Listing): any[] {
  const total = (s: any): number => s.statistics?.counts?.totalDevice ?? -1;
  const byKey = new Map<string, any>();
  for (const { account, item } of listing.rows) {
    const key = `${item.siteId}|${item.hostId}`;
    const seen = byKey.get(key);
    if (!seen || total(item) > total(seen)) byKey.set(key, { ...item, account });
  }
  return [...byKey.values()];
}

// /v1/devices is grouped by console; a console can repeat across pages or keys.
function mergeDevices(listing: Listing): any[] {
  const byHost = new Map<string, { entry: any; devices: Map<string, any> }>();
  for (const { account, item } of listing.rows) {
    let group = byHost.get(item.hostId);
    if (!group) byHost.set(item.hostId, (group = { entry: { ...item, account }, devices: new Map() }));
    for (const d of item.devices || []) group.devices.set(String(d.id || d.mac), d);
  }
  return [...byHost.values()].map((g) => ({ ...g.entry, devices: [...g.devices.values()] }));
}

// Which key last worked for a console (per isolate; only a shortcut, every key is still tried).
const hostRoute = new Map<string, string>();

// A call about one console: try each key until one is allowed (401/403/404 move on, anything else is real).
async function routedGet(accounts: Account[], hostId: string, path: string, params?: Record<string, string>, meter?: Meter): Promise<unknown> {
  if (!/^[A-Za-z0-9:_-]+$/.test(hostId)) throw new Error("host_id must be a host id from list_hosts.");
  const last = hostRoute.get(hostId);
  const ordered = [...accounts].sort((a, b) => Number(b.label === last) - Number(a.label === last));
  const refused: Array<{ label: string; err: UniFiError }> = [];
  for (const a of ordered) {
    try {
      const out = await unifiGet(a.key, path, params, meter);
      hostRoute.set(hostId, a.label);
      return out;
    } catch (err) {
      if (!(err instanceof UniFiError) || ![401, 403, 404].includes(err.status)) throw err;
      refused.push({ label: a.label, err });
    }
  }
  if (refused.length === 1) throw refused[0].err;
  throw new UniFiError(`${refused[0].err.message} - no account was allowed: ${refused.map((r) => `${r.label} (${r.err.status})`).join(", ")}`, refused[0].err.status);
}

// Proxies to a console's local Network Integration API via the Cloud Connector.
// device_offline / DeviceTimeout from api.ui.com almost always means this
// host_id is stale (e.g. left over from a controller migrated to UniFi OS,
// which gets a brand-new host identity rather than updating in place) rather
// than a real outage — so the hint below is worth surfacing every time,
// not just diagnosing it by hand each time someone hits this.
async function connectorGet(env: Env, hostId: string, path: string, params?: Record<string, string>): Promise<unknown> {
  try {
    return await routedGet(activeAccounts(env), hostId, `/v1/connector/consoles/${hostId}/proxy/network/integration${path}`, params);
  } catch (err) {
    const msg = (err as Error).message;
    if (msg.includes("device_offline") || msg.includes("DeviceTimeout")) {
      throw new Error(
        `${msg} — HINT: host_id "${hostId}" may be stale, not actually offline. This commonly happens after a console is migrated to UniFi OS ` +
        `(e.g. a self-hosted install upgraded to UniFi OS Server) — that creates a BRAND NEW host_id rather than updating the old one, and the old ` +
        `host_id stays in list_hosts permanently reporting state:"disconnected". Call list_hosts and look for a DIFFERENT entry with ` +
        `state:"connected" that represents the same console before assuming this is a real outage.`
      );
    }
    throw err;
  }
}

// Auto-paginates a connector-proxied list endpoint (default page size 25 is too
// small for real accounts — some consoles have 80+ sites) up to maxItems total.
async function connectorGetAllPages(env: Env, hostId: string, path: string, maxItems: number): Promise<any[]> {
  const items: any[] = [];
  let offset = 0;
  while (items.length < maxItems) {
    const pageLimit = Math.min(200, maxItems - items.length);
    const page = (await connectorGet(env, hostId, path, { offset: String(offset), limit: String(pageLimit) })) as any;
    const batch = page.data || [];
    items.push(...batch);
    offset += batch.length;
    if (batch.length < pageLimit || offset >= (page.totalCount ?? offset)) break;
  }
  return items;
}

const TOOLS = [
  { name: "healthcheck", description: "Test connectivity to the UniFi Site Manager API and verify every configured API key", inputSchema: { type: "object", properties: {}, required: [] } },
  { name: "list_accounts", description: "List the UI accounts (API keys) this server uses, with what each key can access (from /v1/whoami) and any that fail. Never returns a key.", inputSchema: { type: "object", properties: {} } },
  { name: "unifi_api_get", description: "Read-only escape hatch: GET any UniFi Site Manager API path on api.ui.com (e.g. '/v1/hosts', '/v1/sites', '/v1/devices', '/ea/isp-metrics/5m', '/ea/sd-wan-configs') for data no dedicated tool covers. GET only. Optional query params as an object. Response truncated at 60K chars.", inputSchema: { type: "object", properties: { path: { type: "string", description: "Path starting with '/', e.g. /v1/hosts" }, params: { type: "object", description: "Optional query-string parameters", additionalProperties: true }, account: { type: "string", description: "Optional: which account's key to use (label from list_accounts). Default is the first. Returns one page only." } }, required: ["path"] } },
  { name: "unifi_network_get", description: "Read-only escape hatch into one console's local UniFi Network Integration API, through the Cloud Connector: GET any path under /proxy/network/integration for a host_id from list_hosts - e.g. '/v1/sites', '/v1/sites/{siteId}/devices', '/v1/sites/{siteId}/devices/{deviceId}', '/v1/sites/{siteId}/devices/{deviceId}/statistics/latest', '/v1/sites/{siteId}/clients', '/v1/sites/{siteId}/clients/{clientId}', '/v1/info'. GET only. Optional query params (offset, limit, filter) as an object. Response truncated at 60K chars.", inputSchema: { type: "object", properties: { host_id: { type: "string", description: "Console host_id from list_hosts (state connected)" }, path: { type: "string", description: "Path starting with '/', relative to /proxy/network/integration" }, params: { type: "object", description: "Optional query-string parameters", additionalProperties: true } }, required: ["host_id", "path"] } },

  // Hosts / Sites
  { name: "list_hosts", description: "List all UniFi hosts (consoles/sites) accessible with any configured API key; each is tagged with the account that reaches it", inputSchema: { type: "object", properties: {} } },
  { name: "get_host", description: "Get details of a single UniFi host by ID", inputSchema: { type: "object", properties: { host_id: { type: "string", description: "Host/console ID from list_hosts" } }, required: ["host_id"] } },
  { name: "list_sites", description: "List sites across all hosts", inputSchema: { type: "object", properties: {} } },

  // Devices
  { name: "list_devices", description: "List UniFi devices (APs, switches, gateways) across hosts, optionally filtered to one host", inputSchema: { type: "object", properties: { host_id: { type: "string", description: "Optional: filter to one host" } } } },
  { name: "get_device", description: "Get details of a single UniFi device", inputSchema: { type: "object", properties: { host_id: { type: "string" }, device_id: { type: "string" } }, required: ["host_id", "device_id"] } },

  // ISP / connectivity metrics
  { name: "get_isp_metrics", description: "Get ISP uptime/latency metrics for a host's WAN connection(s)", inputSchema: { type: "object", properties: { host_id: { type: "string" } }, required: ["host_id"] } },

  // Local Network Integration API (via Cloud Connector) — client devices
  { name: "list_network_sites", description: "List local Network-application sites on a specific UniFi console/host. Works for self-hosted controllers too (proxied through the Cloud Connector). Needed to get the site_id used by list_network_devices and list_clients — MSP/multi-site consoles can have many sites (auto-paginated, default up to 500), single-site consoles just have one named 'Default'.", inputSchema: { type: "object", properties: { host_id: { type: "string", description: "Host/console ID from list_hosts" }, search: { type: "string", description: "Optional: only return sites whose name contains this text (case-insensitive)" }, limit: { type: "number", description: "Max sites to return, default 500" } }, required: ["host_id"] } },
  { name: "list_network_devices", description: "List adopted UniFi devices (APs, switches, gateways) on one site via the local Network Integration API. Richer per-device detail than list_devices (ports, radios, uplink topology), and used internally by list_clients to resolve device names.", inputSchema: { type: "object", properties: { host_id: { type: "string" }, site_id: { type: "string", description: "Site ID from list_network_sites" }, limit: { type: "number", description: "Max devices to return, default 200" } }, required: ["host_id", "site_id"] } },
  { name: "list_clients", description: "List client devices (computers, phones, IoT, etc.) connected to a UniFi network, each resolved with the name of the specific AP/switch/gateway it's connected to. Optionally filter to only the clients connected to one device.", inputSchema: { type: "object", properties: { host_id: { type: "string" }, site_id: { type: "string", description: "Site ID from list_network_sites" }, device_id: { type: "string", description: "Optional: only return clients connected to this device (AP/switch/gateway) ID" }, limit: { type: "number", description: "Max clients to return, default 200" } }, required: ["host_id", "site_id"] } },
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
  { const refused = missingRequired(name, args as Record<string, unknown>); if (refused) throw new Error(refused); }
  switch (name) {
    case "unifi_api_get": {
      const path = String(args.path ?? "");
      if (!path.startsWith("/") || path.includes("..") || path.includes("?")) throw new Error("unifi_api_get: path must start with '/', contain no '..' and no '?' (pass query params via params).");
      const params = (args.params && typeof args.params === "object") ? Object.fromEntries(Object.entries(args.params as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined;
      const accounts = activeAccounts(env);
      const account = args.account ? accounts.find((a) => a.label === String(args.account).toLowerCase()) : accounts[0];
      if (!account) throw new Error(`unifi_api_get: unknown account. Use one of: ${accounts.map((a) => a.label).join(", ")}.`);
      const text = JSON.stringify(await unifiGet(account.key, path, params), null, 2);
      return text.length > 60000 ? text.slice(0, 60000) + "\n... [truncated]" : text;
    }
    case "unifi_network_get": {
      const hostId = String(args.host_id ?? "");
      if (!/^[A-Za-z0-9:_-]+$/.test(hostId)) throw new Error("unifi_network_get: host_id must be a host id from list_hosts.");
      const path = String(args.path ?? "");
      if (!path.startsWith("/") || path.includes("..") || path.includes("?")) throw new Error("unifi_network_get: path must start with '/', contain no '..' and no '?' (pass query params via params).");
      const params = (args.params && typeof args.params === "object") ? Object.fromEntries(Object.entries(args.params as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined;
      const text = JSON.stringify(await connectorGet(env, hostId, path, params), null, 2);
      return text.length > 60000 ? text.slice(0, 60000) + "\n... [truncated]" : text;
    }
    case "healthcheck": {
      const listing = await listAcross(activeAccounts(env), "/v1/hosts");
      const lead = listing.failed ? "Partly connected to" : "Connected OK to";
      return `${lead} ${UNIFI_BASE} - ${listing.accounts.map((a) => `${a.account}: ${a.error ? a.error : `${a.count} host(s)`}`).join("; ")}`;
    }

    case "list_accounts": {
      const accounts = activeAccounts(env);
      const results = await Promise.all(accounts.map(async (a) => {
        try {
          const who = (await unifiGet(a.key, "/v1/whoami")) as any;
          // Owner and scope details only for callers that had to present a token.
          return env.MCP_AUTH_TOKEN ? { account: a.label, ok: true, access: who.data } : { account: a.label, ok: true };
        } catch (err) {
          return { account: a.label, ok: false, error: (err as Error).message.slice(0, 300) };
        }
      }));
      const withheld = configuredAccounts(env).length - accounts.length;
      return JSON.stringify({ accounts: results, ...(withheld > 0 ? { withheld, why: "Extra keys are ignored until MCP_AUTH_TOKEN is set." } : {}) }, null, 2);
    }

    case "list_hosts": {
      const listing = await listAcross(activeAccounts(env), "/v1/hosts");
      const data = mergeHosts(listing);
      const full = JSON.stringify({ httpStatusCode: 200, data, accounts: listing.accounts }, null, 2);
      if (full.length <= MAX_HOSTS_CHARS) return full;
      // Many consoles: drop the bulky per-console blobs. get_host still returns everything.
      const slim = data.map(({ userData: _u, reportedState: r, ...h }) => ({ ...h, reportedState: r ? { name: r.name, hostname: r.hostname, version: r.version, state: r.state } : undefined }));
      return JSON.stringify({ httpStatusCode: 200, data: slim, accounts: listing.accounts, note: "Trimmed for size; use get_host for one console's full record." });
    }
    case "get_host": return JSON.stringify(await routedGet(activeAccounts(env), String(args.host_id), `/v1/hosts/${args.host_id}`), null, 2);
    case "list_sites": {
      const listing = await listAcross(activeAccounts(env), "/v1/sites");
      return JSON.stringify({ httpStatusCode: 200, data: mergeSites(listing), accounts: listing.accounts }, null, 2);
    }

    case "list_devices": {
      const hostId = args.host_id ? String(args.host_id) : "";
      const listing = await listAcross(activeAccounts(env), "/v1/devices", hostId ? { hostIds: hostId } : undefined);
      const data = mergeDevices(listing).filter((h) => !hostId || h.hostId === hostId);
      return JSON.stringify({ httpStatusCode: 200, data, accounts: listing.accounts }, null, 2);
    }
    case "get_device": return JSON.stringify(await routedGet(activeAccounts(env), String(args.host_id), `/v1/hosts/${args.host_id}/devices/${args.device_id}`), null, 2);

    case "get_isp_metrics": return JSON.stringify(await routedGet(activeAccounts(env), String(args.host_id), `/v1/hosts/${args.host_id}/isp-metrics`), null, 2);

    case "list_network_sites": {
      const sites = await connectorGetAllPages(env, args.host_id as string, "/v1/sites", Number(args.limit ?? 500));
      const search = (args.search as string | undefined)?.toLowerCase();
      const filtered = search ? sites.filter((s: any) => (s.name || "").toLowerCase().includes(search)) : sites;
      return JSON.stringify({ count: filtered.length, totalOnConsole: sites.length, sites: filtered }, null, 2);
    }

    case "list_network_devices": {
      const devices = await connectorGetAllPages(env, args.host_id as string, `/v1/sites/${args.site_id}/devices`, Number(args.limit ?? 200));
      return JSON.stringify({ count: devices.length, devices }, null, 2);
    }

    case "list_clients": {
      const hostId = args.host_id as string;
      const siteId = args.site_id as string;
      const limit = Number(args.limit ?? 200);

      const devices = await connectorGetAllPages(env, hostId, `/v1/sites/${siteId}/devices`, 500);
      const deviceNameById = new Map(devices.map((d: any) => [d.id, d.name || d.model || d.id]));

      const clients = await connectorGetAllPages(env, hostId, `/v1/sites/${siteId}/clients`, limit);

      const enriched = clients.map((c: any) => ({
        id: c.id,
        name: c.name,
        type: c.type,
        macAddress: c.macAddress,
        ipAddress: c.ipAddress,
        connectedAt: c.connectedAt,
        uplinkDeviceId: c.uplinkDeviceId ?? null,
        uplinkDeviceName: c.uplinkDeviceId ? deviceNameById.get(c.uplinkDeviceId) ?? c.uplinkDeviceId : null,
        access: c.access,
      }));

      const filtered = args.device_id ? enriched.filter((c) => c.uplinkDeviceId === args.device_id) : enriched;
      return JSON.stringify({ count: filtered.length, clients: filtered }, null, 2);
    }

    default: throw new Error(`Unknown tool: ${name}`);
  }
}

// ============================================================
// Wallboard status route — device online/offline counts per SITE (one
// tile per real client), for the Network zone alongside Ninja, Meraki,
// and Peplink.
//
// Earlier versions of this route grouped by HOST/console instead of by
// site, using GET /v1/devices (device list, one entry per console) and,
// for one version, an N-requests-per-console fan-out through the local
// Network Integration API to break a shared console's sites out — both
// wrong or impractical. The fix: GET /v1/sites is a DIFFERENT cloud-level
// endpoint (confirmed live) that returns every site across every console
// in ONE call, each with a client-facing name (meta.desc) and device
// counts already computed server-side (statistics.counts.totalDevice /
// offlineDevice) — no per-site fan-out needed at all, and no risk of
// hitting Cloudflare's per-invocation subrequest cap the way the fan-out
// did on a console with 87 sites.
//
// The same site can appear more than once in the response under
// different hostIds (confirmed live, e.g. a site reachable via both an
// old and current console identity after a migration) — deduped by
// siteId, first occurrence wins. Sites with no devices (statistics null,
// or totalDevice 0 — e.g. a decommissioned site) are dropped rather than
// showing an empty tile. This endpoint doesn't return individual device
// names, only counts, so offlineDevices is always empty here (the
// Network zone's UI doesn't currently render per-device names for
// org-level tiles anyway, only the total/offline counts).
//
// meta.desc isn't always a client name: several single-site consoles were
// never given a custom site description and still report the literal
// site default ("Default") — confirmed live across 4 separate consoles.
// Using meta.desc alone there would collapse several different clients
// down to indistinguishable "Default" tiles, a regression from the old
// hostName-based tiles (which WERE client-specific for these single-site
// consoles, just not for the one shared multi-tenant console this route
// was rewritten to handle). So a second bulk call (GET /v1/devices, same
// one this route used pre-rewrite) resolves hostId -> hostName, and a
// generic site desc falls back to that.
// ============================================================

function isGenericSiteName(desc: string | undefined): boolean {
  return !desc || desc.trim().toLowerCase() === "default";
}

// ============================================================
// Stale devices (Roger, 2026-11-19): a device offline for more than
// STALE_DAYS is left out of the wallboard's totals and offline counts -
// shelved or abandoned hardware, not an outage.
//
// The cloud API /status is built from has no last-seen time: /v1/sites
// gives counts only and /v1/devices has status but no date. The classic
// Network API on the console does, and the Cloud Connector proxies it
// (confirmed live): .../proxy/network/api/s/{site}/stat/device-basic is a
// tiny list of {mac, state} (state 0 = offline) and .../stat/device/{mac}
// is one device with last_seen (epoch seconds). The full stat/device list
// is hundreds of KB per site, far too heavy to parse here.
//
// So a cron run every 10 minutes (scheduled(), below) walks the sites that
// have offline devices, least recently checked first, within a budget of
// 40 outbound calls (free plan: 50 per invocation): one device-basic call
// per site, plus one stat/device/{mac} call the first time a device is
// seen offline. The result - siteId -> { mac: last_seen } for offline
// devices only - is one KV record (UNIFI_STALE, key "stale"), written once
// per run (144 writes a day; the free plan allows 1,000). /status reads it
// and subtracts the devices of each site whose last_seen is older than
// STALE_DAYS. A device that comes back online is dropped from the record
// on the next visit to its site, and at once from /status whenever the
// offline count of the site is 0.
//
// Limits: a console no API key is allowed to reach answers 403 on the
// connector (confirmed live on one); its host is skipped for a day and its
// sites are simply not filtered. A site is revisited about once an hour,
// which is plenty for a 30-day threshold.
// ============================================================

const STALE_DAYS = 30;
const STALE_KEY = "stale";
const STALE_CALL_BUDGET = 40;
const MAX_HOSTS_CHARS = 150000;

interface StaleRecord {
  updated: string;
  sites: Record<string, { checked: number; offline: Record<string, number> }>;
  badHosts: Record<string, number>; // hostId -> epoch seconds until which it is skipped
}

async function refreshStaleRecord(env: Env): Promise<void> {
  if (!env.UNIFI_STALE) return;
  const now = Math.floor(Date.now() / 1000);
  const rec: StaleRecord = (await env.UNIFI_STALE.get<StaleRecord>(STALE_KEY, { type: "json" })) || { updated: "", sites: {}, badHosts: {} };
  rec.sites = rec.sites || {};
  rec.badHosts = rec.badHosts || {};
  for (const [h, until] of Object.entries(rec.badHosts)) if (until <= now) delete rec.badHosts[h];

  const accounts = statusAccounts(env);
  const meter: Meter = { calls: 0 };
  const sitesListing = await listAcross(accounts, "/v1/sites", undefined, meter);
  // The same site can be listed under more than one hostId; keep them all so a dead one can be skipped.
  const bySiteId = new Map<string, { name: string; offline: number; hostIds: string[] }>();
  for (const s of mergeSites(sitesListing)) {
    const e = bySiteId.get(s.siteId);
    if (e) { e.hostIds.push(s.hostId); continue; }
    bySiteId.set(s.siteId, { name: s.meta?.name, offline: s.statistics?.counts?.offlineDevice || 0, hostIds: [s.hostId] });
  }

  // With a key failing, its sites are only missing from this run, so keep their records.
  for (const id of sitesListing.failed ? [] : Object.keys(rec.sites)) {
    const s = bySiteId.get(id);
    if (!s || s.offline === 0) delete rec.sites[id];
  }

  const due = [...bySiteId.entries()]
    .filter(([, s]) => s.offline > 0 && s.name)
    .sort((a, b) => (rec.sites[a[0]]?.checked || 0) - (rec.sites[b[0]]?.checked || 0));

  for (const [siteId, s] of due) {
    // One call can cost one request per key while the right key is being found.
    if (meter.calls + accounts.length > STALE_CALL_BUDGET) break;
    const hostId = s.hostIds.find((h) => !rec.badHosts[h]);
    if (!hostId) continue;
    const base = `/v1/connector/consoles/${hostId}/proxy/network/api/s/${s.name}/stat`;
    let basic: any[];
    try {
      basic = ((await routedGet(accounts, hostId, `${base}/device-basic`, undefined, meter)) as any).data || [];
    } catch {
      rec.badHosts[hostId] = now + 24 * 3600;
      continue;
    }
    const entry = rec.sites[siteId] || { checked: 0, offline: {} };
    const offlineMacs = new Set<string>(basic.filter((d) => d.state === 0 && d.mac).map((d) => String(d.mac)));
    for (const mac of Object.keys(entry.offline)) if (!offlineMacs.has(mac)) delete entry.offline[mac];
    let complete = true;
    for (const mac of offlineMacs) {
      if (entry.offline[mac]) continue;
      if (meter.calls + accounts.length > STALE_CALL_BUDGET) { complete = false; break; }
      try {
        const dev = (((await routedGet(accounts, hostId, `${base}/device/${mac}`, undefined, meter)) as any).data || [])[0];
        entry.offline[mac] = Number(dev?.last_seen) || now; // never seen: the clock starts now
      } catch {
        complete = false; // picked up on the next visit
      }
    }
    // A site left half-read keeps its old "checked" time so it is next in line.
    if (complete) entry.checked = now;
    rec.sites[siteId] = entry;
  }

  rec.updated = new Date().toISOString();
  await env.UNIFI_STALE.put(STALE_KEY, JSON.stringify(rec));
}

async function buildNetworkStatus(env: Env) {
  const accounts = statusAccounts(env);
  const [sitesListing, devicesListing, staleRec] = await Promise.all([
    listAcross(accounts, "/v1/sites"),
    listAcross(accounts, "/v1/devices"),
    env.UNIFI_STALE ? env.UNIFI_STALE.get<StaleRecord>(STALE_KEY, { type: "json" }).catch(() => null) : Promise.resolve(null),
  ]);
  const staleBefore = Date.now() / 1000 - STALE_DAYS * 24 * 3600;
  let staleHidden = 0;
  const allSites: any[] = mergeSites(sitesListing);
  const hostNameById = new Map<string, string>(mergeDevices(devicesListing).map((h: any) => [h.hostId, h.hostName]));

  const bySiteId = new Map<string, any>();
  for (const s of allSites) {
    if (!bySiteId.has(s.siteId)) bySiteId.set(s.siteId, s);
  }

  const networks = [...bySiteId.values()]
    .filter((s) => s.statistics && s.statistics.counts.totalDevice > 0)
    .map((s) => {
      const siteName = s.meta.desc || s.meta.name;
      const orgName = isGenericSiteName(siteName) ? hostNameById.get(s.hostId) || siteName || `Site ${s.siteId}` : siteName;
      const offlineCount: number = s.statistics.counts.offlineDevice || 0;
      const tracked = Object.values(staleRec?.sites?.[s.siteId]?.offline || {}) as number[];
      const stale = Math.min(offlineCount, tracked.filter((lastSeen) => lastSeen < staleBefore).length);
      staleHidden += stale;
      return {
        orgName,
        totalDevices: s.statistics.counts.totalDevice - stale,
        offlineCount: offlineCount - stale,
        offlineDevices: [] as unknown[],
      };
    })
    .filter((n) => n.totalDevices > 0);

  return {
    updated: new Date().toISOString(),
    networks,
    accountsFailed: Math.max(sitesListing.failed, devicesListing.failed), // count only: this route is public
    staleHidden,
    staleDays: STALE_DAYS,
    staleTracking: staleRec ? { updated: staleRec.updated, sitesTracked: Object.keys(staleRec.sites || {}).length, hostsSkipped: Object.keys(staleRec.badHosts || {}).length } : null,
  };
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
  // Cron (wrangler.jsonc "triggers"): keeps the stale-device record current. See "Stale devices" above.
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
    ctx.waitUntil(refreshStaleRecord(env).catch((err) => console.error(`stale refresh failed: ${(err as Error).message}`)));
  },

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
    const publicRead = (request.method === "GET" || request.method === "HEAD") && ["/health", "/status", "/licenses"].includes(url.pathname);
    if (env.MCP_AUTH_TOKEN && !publicRead) {
      const provided = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
      if (!timingSafeEqual(provided, env.MCP_AUTH_TOKEN)) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { ...JSON_HEADERS, "WWW-Authenticate": "Bearer" } });
      }
    }
    if (url.pathname === "/health") return new Response(JSON.stringify({ status: "ok" }), { headers: JSON_HEADERS });
    if (url.pathname === "/status") {
      try {
        const status = await buildNetworkStatus(env);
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
          if (method === "initialize") responses.push({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "UniFi MCP Server", version: "1.0.0" } } });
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
    return new Response("UniFi MCP Server - POST /mcp, GET /status, GET /health", { status: 200, headers: CORS });
  },
};
