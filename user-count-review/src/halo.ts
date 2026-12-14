// The ONLY Halo calls this app can make. Anything else throws before a request is built.
//   GET  /RecurringInvoice/{id}     GET /Client/{id}     POST /RecurringInvoice
// (plus POST /auth/token to get the bearer token). Same credentials and secret names as halopsa-mcp.
import type { Env } from "./env";

const ALLOWED: Array<{ method: string; path: RegExp }> = [
  { method: "GET", path: /^\/RecurringInvoice\/-?\d+$/ },
  { method: "GET", path: /^\/Client\/\d+$/ },
  { method: "POST", path: /^\/RecurringInvoice$/ },
];
export function haloAllowed(method: string, path: string): boolean {
  return ALLOWED.some((a) => a.method === method && a.path.test(path));
}

let cached: { token: string; expiresAt: number } | null = null;
async function token(env: Env): Promise<string> {
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  const res = await fetch(`${env.HALO_BASE_URL}/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: env.HALO_CLIENT_ID, client_secret: env.HALO_CLIENT_SECRET, scope: "all" }).toString(),
  });
  if (!res.ok) throw new Error(`Halo sign-in failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const d = (await res.json()) as { access_token: string; expires_in?: number };
  cached = { token: d.access_token, expiresAt: Date.now() + (Math.min(d.expires_in ?? 600, 3600) - 60) * 1000 };
  return d.access_token;
}

export interface HaloResult { status: number; ok: boolean; json: any; text: string }
export async function halo(env: Env, method: "GET" | "POST", path: string, opts: { params?: Record<string, string>; body?: unknown } = {}): Promise<HaloResult> {
  if (!haloAllowed(method, path)) throw new Error(`Refused: this app may not call Halo ${method} ${path}`);
  const url = new URL(`${env.HALO_BASE_URL}/api${path}`);
  for (const [k, v] of Object.entries(opts.params ?? {})) url.searchParams.set(k, v);
  const send = async () => fetch(url.toString(), {
    method,
    headers: { Authorization: `Bearer ${await token(env)}`, ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  let res = await send();
  if (res.status === 401 && method === "GET") { cached = null; res = await send(); } // a write is never sent twice
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, ok: res.ok, json, text };
}
export async function haloRead(env: Env, path: string, params?: Record<string, string>): Promise<any> {
  const r = await halo(env, "GET", path, { params });
  if (!r.ok) throw new Error(`Halo GET ${path} failed (${r.status}): ${r.text.slice(0, 300)}`);
  return r.json;
}
