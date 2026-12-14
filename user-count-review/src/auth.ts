// Microsoft Entra ID sign-in (OpenID Connect, authorization code + PKCE, single tenant) and the
// signed session cookie. A session is honoured only while its address is still in REVIEWER_EMAILS.
import { reviewers, type Env } from "./env";

const SESSION = "__Host-ucr_session", LOGIN = "__Host-ucr_login";
const SESSION_HOURS = 8;
const enc = new TextEncoder();
const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const rand = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));

async function hmac(env: Env, data: string): Promise<string> {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw new Error("SESSION_SECRET is not set (32+ characters)");
  const key = await crypto.subtle.importKey("raw", enc.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function seal(env: Env, kind: string, payload: object): Promise<string> {
  const body = b64u(enc.encode(JSON.stringify(payload)));
  return `${body}.${await hmac(env, `${kind}.${body}`)}`;
}
async function open<T>(env: Env, kind: string, value: string | undefined): Promise<T | null> {
  if (!value) return null;
  const [body, sig] = value.split(".");
  if (!body || !sig || !same(sig, await hmac(env, `${kind}.${body}`))) return null;
  try {
    const p = JSON.parse(new TextDecoder().decode(unb64u(body)));
    return typeof p.exp === "number" && p.exp > Date.now() ? (p as T) : null;
  } catch { return null; }
}
function cookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("Cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
}
const setCookie = (name: string, value: string, maxAge: number) => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

export async function sessionEmail(req: Request, env: Env): Promise<string | null> {
  const s = await open<{ email: string }>(env, "session", cookie(req, SESSION));
  return s && reviewers(env).includes(s.email) ? s.email : null;
}

const authority = (env: Env) => `https://login.microsoftonline.com/${env.ENTRA_TENANT_ID}`;
const redirectUri = (env: Env) => `${env.APP_URL.replace(/\/+$/, "")}/auth/callback`;

export async function login(env: Env): Promise<Response> {
  const state = rand(), nonce = rand(), verifier = rand(48);
  const challenge = b64u(await crypto.subtle.digest("SHA-256", enc.encode(verifier)));
  const u = new URL(`${authority(env)}/oauth2/v2.0/authorize`);
  u.search = new URLSearchParams({ client_id: env.ENTRA_CLIENT_ID, response_type: "code", redirect_uri: redirectUri(env), response_mode: "query", scope: "openid profile email", state, nonce, code_challenge: challenge, code_challenge_method: "S256", prompt: "select_account" }).toString();
  const c = await seal(env, "login", { state, nonce, verifier, exp: Date.now() + 10 * 60 * 1000 });
  return new Response(null, { status: 302, headers: { Location: u.toString(), "Set-Cookie": setCookie(LOGIN, c, 600), "Cache-Control": "no-store" } });
}

let jwks: { keys: any[]; at: number } | null = null;
async function signingKey(env: Env, kid: string): Promise<CryptoKey> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!jwks || Date.now() - jwks.at > 60 * 60 * 1000 || attempt === 1) {
      const res = await fetch(`${authority(env)}/discovery/v2.0/keys`);
      if (!res.ok) throw new Error(`could not load Microsoft's signing keys (${res.status})`);
      jwks = { keys: ((await res.json()) as { keys: any[] }).keys, at: Date.now() };
    }
    const jwk = jwks.keys.find((k) => k.kid === kid);
    if (jwk) return crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  }
  throw new Error("the sign-in token was signed with an unknown key");
}
async function verifyIdToken(env: Env, jwt: string, nonce: string): Promise<Record<string, any>> {
  const [h, p, s] = jwt.split(".");
  if (!h || !p || !s) throw new Error("malformed sign-in token");
  const header = JSON.parse(new TextDecoder().decode(unb64u(h)));
  if (header.alg !== "RS256") throw new Error("unexpected token algorithm");
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", await signingKey(env, header.kid), unb64u(s), enc.encode(`${h}.${p}`));
  if (!ok) throw new Error("sign-in token signature is not valid");
  const c = JSON.parse(new TextDecoder().decode(unb64u(p)));
  const now = Date.now() / 1000;
  if (c.aud !== env.ENTRA_CLIENT_ID) throw new Error("sign-in token is for another application");
  if (c.tid !== env.ENTRA_TENANT_ID || c.iss !== `${authority(env)}/v2.0`) throw new Error("sign-in token is from another tenant");
  if (typeof c.exp !== "number" || c.exp < now - 60 || (typeof c.nbf === "number" && c.nbf > now + 300)) throw new Error("sign-in token has expired");
  if (c.nonce !== nonce) throw new Error("sign-in token does not match this sign-in attempt");
  return c;
}

export async function callback(req: Request, env: Env): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const clear = setCookie(LOGIN, "", 0);
  const fail = (status: number, msg: string) => new Response(`Sign-in failed: ${msg}`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Set-Cookie": clear, "Cache-Control": "no-store" } });
  const pending = await open<{ state: string; nonce: string; verifier: string }>(env, "login", cookie(req, LOGIN));
  if (q.get("error")) return fail(400, `${q.get("error")}: ${(q.get("error_description") ?? "").slice(0, 300)}`);
  if (!pending || !q.get("state") || !same(pending.state, q.get("state")!) || !q.get("code")) return fail(400, "this sign-in attempt has expired. Open the app again.");
  const res = await fetch(`${authority(env)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.ENTRA_CLIENT_ID, client_secret: env.ENTRA_CLIENT_SECRET, grant_type: "authorization_code", code: q.get("code")!, redirect_uri: redirectUri(env), code_verifier: pending.verifier, scope: "openid profile email" }).toString(),
  });
  if (!res.ok) {
    const e = (await res.json().catch(() => ({}))) as { error?: string; error_description?: string };
    return fail(502, `Microsoft refused the sign-in (${e.error ?? res.status}): ${(e.error_description ?? "").slice(0, 200)}`);
  }
  let claims: Record<string, any>;
  try { claims = await verifyIdToken(env, ((await res.json()) as { id_token: string }).id_token, pending.nonce); }
  catch (e) { return fail(401, (e as Error).message); }
  const email = String(claims.preferred_username ?? claims.email ?? "").toLowerCase();
  if (!email || !reviewers(env).includes(email)) return fail(403, `${email || "this account"} is not on the reviewer list.`);
  const session = await seal(env, "session", { email, exp: Date.now() + SESSION_HOURS * 3600 * 1000 });
  const h = new Headers({ Location: "/", "Cache-Control": "no-store" });
  h.append("Set-Cookie", clear);
  h.append("Set-Cookie", setCookie(SESSION, session, SESSION_HOURS * 3600));
  return new Response(null, { status: 302, headers: h });
}
export function logout(): Response {
  return new Response("Signed out.", { headers: { "Content-Type": "text/plain; charset=utf-8", "Set-Cookie": setCookie(SESSION, "", 0), "Cache-Control": "no-store" } });
}

// ---- Mail (Microsoft Graph, application permission Mail.Send on the same app registration) ----
export async function sendMail(env: Env, subject: string, text: string): Promise<void> {
  const to = reviewers(env);
  if (!env.MAIL_FROM || !to.length) throw new Error("MAIL_FROM or REVIEWER_EMAILS is not set");
  const t = await fetch(`${authority(env)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.ENTRA_CLIENT_ID, client_secret: env.ENTRA_CLIENT_SECRET, grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }).toString(),
  });
  if (!t.ok) throw new Error(`Graph sign-in failed (${t.status})`);
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(env.MAIL_FROM)}/sendMail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${((await t.json()) as { access_token: string }).access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ message: { subject, body: { contentType: "Text", content: text }, toRecipients: to.map((address) => ({ emailAddress: { address } })) }, saveToSentItems: true }),
  });
  if (!res.ok) throw new Error(`Graph sendMail failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
}
