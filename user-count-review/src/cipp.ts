// Read-only against CIPP: GET only, and only the two endpoints named here.
// Auth is CIPP's documented client-credentials flow (docs.cipp.app > API documentation > Setup &
// Authentication): POST login.microsoftonline.com/{tenant}/oauth2/v2.0/token, scope api://{client id}/.default.
import type { Env } from "./env";
import { countLicensedUsers, type CountResult } from "./core";

const ENDPOINTS = new Set(["ListTenants", "ListUsers"]);
let cached: { token: string; expiresAt: number } | null = null;
async function token(env: Env): Promise<string> {
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  const url = env.CIPP_TOKEN_URL || `https://login.microsoftonline.com/${env.CIPP_TENANT_ID}/oauth2/v2.0/token`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.CIPP_CLIENT_ID, client_secret: env.CIPP_CLIENT_SECRET, scope: `api://${env.CIPP_CLIENT_ID}/.default`, grant_type: "client_credentials" }).toString(),
  });
  if (!res.ok) throw new Error(`CIPP sign-in failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const d = (await res.json()) as { access_token: string; expires_in?: number };
  cached = { token: d.access_token, expiresAt: Date.now() + ((d.expires_in ?? 3600) - 60) * 1000 };
  return d.access_token;
}
async function cippGet(env: Env, endpoint: string, params?: Record<string, string>): Promise<any> {
  if (!ENDPOINTS.has(endpoint)) throw new Error(`Refused: this app may not call CIPP ${endpoint}`);
  const url = new URL(`${env.CIPP_URL.replace(/\/+$/, "")}/api/${endpoint}`);
  for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
  let res: Response;
  try { res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${await token(env)}` } }); }
  catch (e) { throw new Error(`CIPP unreachable: ${(e as Error).message}`); }
  if (!res.ok) throw new Error(`CIPP ${endpoint} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

let tenants: { rows: any[]; at: number } | null = null;
async function listTenants(env: Env): Promise<any[]> {
  if (tenants && Date.now() - tenants.at < 10 * 60 * 1000) return tenants.rows;
  const rows = await cippGet(env, "ListTenants");
  if (!Array.isArray(rows)) throw new Error("CIPP ListTenants did not return a list");
  tenants = { rows, at: Date.now() };
  return rows;
}
export class TenantNotFound extends Error {}
export async function countForTenant(env: Env, domain: string): Promise<CountResult> {
  const want = domain.trim().toLowerCase();
  if (!want) throw new TenantNotFound("no CIPP tenant domain is set for this client");
  const t = (await listTenants(env)).find((x) => [x.defaultDomainName, x.initialDomainName, x.customerId].some((v) => String(v ?? "").toLowerCase() === want));
  if (!t) throw new TenantNotFound(`tenant ${domain} was not found in CIPP`);
  if (t.LastGraphError) throw new Error(`CIPP cannot read tenant ${domain}: ${String(t.LastGraphError).slice(0, 160)}`);
  return countLicensedUsers(await cippGet(env, "ListUsers", { tenantFilter: String(t.defaultDomainName) }));
}
