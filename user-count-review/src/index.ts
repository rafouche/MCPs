// user-count-review: monthly review of Halo recurring-invoice user counts against Microsoft 365.
// Every route needs a signed-in reviewer except the two sign-in routes themselves. The cron run
// builds the comparison and emails a link; only POST /api/approve, by a signed-in reviewer, can
// write to Halo, and only when DRY_RUN is "false".
import schema from "../schema.sql";
import { isDryRun, num, reviewers, type Env } from "./env";
import { callback, login, logout, sendMail, sessionEmail } from "./auth";
import { halo, haloRead } from "./halo";
import { countForTenant, TenantNotFound } from "./cipp";
import { analyzeTemplate, buildWriteBody, exceedsThreshold, slimLines, verifyReadBack, type TemplateRule } from "./core";

// ---- storage ------------------------------------------------------------------------------------
let ready: Promise<unknown> | null = null;
function db(env: Env): Promise<unknown> {
  ready ??= env.DB.batch(schema.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean).map((s) => env.DB.prepare(s))).catch((e) => { ready = null; throw e; });
  return ready;
}
interface Client { halo_client_id: number; name: string; enabled: number; mode: string; template_id: number; tenant_domain: string }
interface Comparison {
  halo_client_id: number; run_id: string; refreshed_at: string; state: string; message: string;
  current_qty: number | null; new_qty: number | null; rate: number | null; disabled_licensed: number | null; disabled_users: string;
  billable_line_id: number | null; seat_line_id: number | null; seat_qty: number | null;
  decision: string; decided_by: string; decided_at: string; decided_qty: number | null;
}
const now = () => new Date().toISOString();
const rule = (env: Env, c: Client): TemplateRule => ({ billableItemId: num(env.BILLABLE_ITEM_ID, 2), seatItemId: num(env.SEAT_ITEM_ID, 1361), clientId: c.halo_client_id });
const getClient = (env: Env, id: number) => env.DB.prepare("SELECT * FROM clients WHERE halo_client_id = ?").bind(id).first<Client>();
const getComparison = (env: Env, id: number) => env.DB.prepare("SELECT * FROM comparisons WHERE halo_client_id = ?").bind(id).first<Comparison>();

async function audit(env: Env, e: { reviewer: string; action: string; client: Client; line_ids?: number[]; old_qty?: number | null; new_qty?: number | null; dry_run?: boolean; http_status?: number | null; readback?: string; detail?: unknown }): Promise<number> {
  const r = await env.DB.prepare("INSERT INTO audit (at, reviewer, action, halo_client_id, client_name, template_id, line_ids, old_qty, new_qty, dry_run, http_status, readback, detail) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(now(), e.reviewer, e.action, e.client.halo_client_id, e.client.name, e.client.template_id, JSON.stringify(e.line_ids ?? []), e.old_qty ?? null, e.new_qty ?? null, e.dry_run ? 1 : 0, e.http_status ?? null, e.readback ?? "not_run", JSON.stringify(e.detail ?? {})).run();
  return Number(r.meta.last_row_id);
}

// ---- building one client's comparison (reads only) ------------------------------------------------
const truthy = (v: unknown) => v === true || v === 1 || ["true", "1", "yes", "on"].includes(String(v ?? "").trim().toLowerCase());
async function isEnabled(env: Env, c: Client): Promise<boolean> {
  const field = (env.HALO_ONOFF_FIELD ?? "").trim();
  if (!field) return c.enabled === 1;
  const rec = await haloRead(env, `/Client/${c.halo_client_id}`, { includedetails: "true" });
  const cf = (Array.isArray(rec?.customfields) ? rec.customfields : []).find((f: any) => String(f?.name ?? "").toLowerCase() === field.toLowerCase());
  if (!cf) throw new Error(`the on/off field ${field} is not on this Halo client`);
  return truthy(cf.value);
}
async function refreshClient(env: Env, c: Client, runId = ""): Promise<void> {
  const prev = await getComparison(env, c.halo_client_id);
  const row: Partial<Comparison> = { state: "ok", message: "", current_qty: null, new_qty: null, rate: null, disabled_licensed: null, disabled_users: "[]", billable_line_id: null, seat_line_id: null, seat_qty: null };
  try {
    if (!(await isEnabled(env, c))) row.state = "off";
    else {
      const info = analyzeTemplate(await haloRead(env, `/RecurringInvoice/${c.template_id}`), rule(env, c));
      if (!info.ok) { row.state = "needs_setup"; row.message = info.reason; }
      else {
        Object.assign(row, { current_qty: info.currentQty, rate: info.rate, billable_line_id: info.billableLineId, seat_line_id: info.seatLineId, seat_qty: info.seatQty });
        if (c.mode === "automatic") {
          const n = await countForTenant(env, c.tenant_domain);
          Object.assign(row, { new_qty: n.count, disabled_licensed: n.disabledLicensed, disabled_users: JSON.stringify(n.disabledUsers.slice(0, 50)) });
        }
      }
    }
  } catch (e) {
    row.state = "error";
    row.message = (e instanceof TenantNotFound ? "Tenant not found: " : "") + (e as Error).message.slice(0, 400);
  }
  // A decision stands only while the numbers it was made on are unchanged.
  const keep = !!prev && prev.state === row.state && prev.current_qty === row.current_qty && prev.new_qty === row.new_qty && prev.seat_qty === row.seat_qty;
  await env.DB.prepare("INSERT OR REPLACE INTO comparisons (halo_client_id, run_id, refreshed_at, state, message, current_qty, new_qty, rate, disabled_licensed, disabled_users, billable_line_id, seat_line_id, seat_qty, decision, decided_by, decided_at, decided_qty) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(c.halo_client_id, runId || prev?.run_id || "", now(), row.state, row.message, row.current_qty, row.new_qty, row.rate, row.disabled_licensed, row.disabled_users, row.billable_line_id, row.seat_line_id, row.seat_qty,
      keep ? prev!.decision : "", keep ? prev!.decided_by : "", keep ? prev!.decided_at : "", keep ? prev!.decided_qty : null).run();
}

// ---- page data ------------------------------------------------------------------------------------
async function state(env: Env, email: string): Promise<unknown> {
  const pct = num(env.THRESHOLD_PERCENT, 20), users = num(env.THRESHOLD_USERS, 5);
  const clients = (await env.DB.prepare("SELECT * FROM clients ORDER BY name COLLATE NOCASE").all<Client>()).results;
  const comps = new Map((await env.DB.prepare("SELECT * FROM comparisons").all<Comparison>()).results.map((c) => [c.halo_client_id, c]));
  return {
    user: email, dry_run: isDryRun(env), threshold: { percent: pct, users }, switch_in_halo: !!(env.HALO_ONOFF_FIELD ?? "").trim(),
    clients: clients.map((c) => {
      const k = comps.get(c.halo_client_id);
      const cur = k?.current_qty ?? null, next = k?.new_qty ?? null;
      const seatOff = k?.seat_qty != null && next != null && k.seat_qty !== next;
      return {
        id: c.halo_client_id, name: c.name, mode: c.mode, template_id: c.template_id, tenant_domain: c.tenant_domain,
        refreshed_at: k?.refreshed_at ?? null, state: k?.state ?? "not_loaded", message: k?.message ?? "",
        current_qty: cur, new_qty: next, rate: k?.rate ?? null, seat_qty: k?.seat_qty ?? null, has_seat_line: k?.seat_line_id != null,
        disabled_licensed: k?.disabled_licensed ?? null, disabled_users: JSON.parse(k?.disabled_users || "[]"),
        changed: cur != null && next != null && (cur !== next || seatOff),
        over_threshold: cur != null && next != null && exceedsThreshold(cur, next, pct, users),
        decision: k?.decision ?? "", decided_by: k?.decided_by ?? "", decided_at: k?.decided_at ?? "", decided_qty: k?.decided_qty ?? null,
      };
    }),
  };
}

// ---- approve: the only code path that can write to Halo -------------------------------------------
class Refusal extends Error { constructor(public status: number, msg: string) { super(msg); } }
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function approve(env: Env, email: string, b: any): Promise<unknown> {
  const c = await getClient(env, Number(b.client_id));
  const k = c && (await getComparison(env, c.halo_client_id));
  if (!c || !k) throw new Refusal(404, "Unknown client, or its counts have not been loaded yet.");
  if (k.state !== "ok") throw new Refusal(409, `This client cannot be approved (${k.state}). Refresh counts first.`);
  const qty = c.mode === "manual" ? Number(b.qty) : Number(k.new_qty);
  if (!Number.isInteger(qty) || qty < 1 || qty > 100000) throw new Refusal(400, "The new quantity must be a whole number of 1 or more.");
  if (c.mode !== "manual" && Number(b.qty) !== qty) throw new Refusal(409, "The count on the page is out of date. Refresh counts and try again.");

  // Read the template again now: the write is built from this copy, never from a stored one.
  const before = await haloRead(env, `/RecurringInvoice/${c.template_id}`);
  const info = analyzeTemplate(before, rule(env, c));
  if (!info.ok) throw new Refusal(409, `Needs setup: ${info.reason}. Nothing was sent.`);
  if (info.currentQty !== Number(b.seen_current)) throw new Refusal(409, `The quantity in Halo is now ${info.currentQty}, not the ${b.seen_current} shown on the page. Refresh counts and try again.`);
  const lineIds = [info.billableLineId, ...(info.seatLineId != null ? [info.seatLineId] : [])];
  const noChange = info.currentQty === qty && (info.seatQty == null || info.seatQty === qty);
  if (noChange && b.noop_test !== true) throw new Refusal(400, "Halo already has this quantity. Nothing to do.");
  const over = exceedsThreshold(info.currentQty, qty, num(env.THRESHOLD_PERCENT, 20), num(env.THRESHOLD_USERS, 5));
  if (over && b.bulk === true) throw new Refusal(409, "This change is over the warning threshold and must be approved on its own.");

  const body = buildWriteBody(before, lineIds, qty);
  const change = lineIds.map((id) => ({ line_id: id, qty_order_from: Number(before.lines.find((l: any) => Number(l.id) === id).qty_order), qty_order_to: qty }));
  const base = { reviewer: email, client: c, line_ids: lineIds, old_qty: info.currentQty, new_qty: qty };
  const decide = (d: string, cur: number) => env.DB.prepare("UPDATE comparisons SET decision = ?, decided_by = ?, decided_at = ?, decided_qty = ?, current_qty = ?, seat_qty = ? WHERE halo_client_id = ?")
    .bind(d, email, now(), qty, cur, d === "approved" && k.seat_line_id != null ? qty : k.seat_qty, c.halo_client_id).run();

  if (isDryRun(env)) {
    const id = await audit(env, { ...base, action: "approve_dry_run", dry_run: true, detail: { change, lines_before: slimLines(before) } });
    await decide("dry_run", info.currentQty);
    return { dry_run: true, audit_id: id, wrote: false, change, lines_sent: body[0].lines.length, request: { method: "POST", url: `${env.HALO_BASE_URL}/api/RecurringInvoice`, body } };
  }

  let res;
  try { res = await halo(env, "POST", "/RecurringInvoice", { body }); }
  catch (e) {
    const id = await audit(env, { ...base, action: "write_failed", detail: { error: (e as Error).message.slice(0, 500), note: "the request may or may not have reached Halo", change } });
    throw new Refusal(502, `Halo write failed: ${(e as Error).message}. Check the template in Halo before trying again (audit #${id}).`);
  }
  if (!res.ok) {
    const id = await audit(env, { ...base, action: "write_failed", http_status: res.status, detail: { error: res.text.slice(0, 500), change } });
    throw new Refusal(502, `Halo write failed (HTTP ${res.status}): ${res.text.slice(0, 200)} (audit #${id}).`);
  }
  // Read back and compare with the copy from before the write. Halo can take a moment to show it.
  let after: any = null, check = verifyReadBack(before, null, lineIds, qty);
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(700);
    try { after = await haloRead(env, `/RecurringInvoice/${c.template_id}`); } catch { after = null; }
    check = verifyReadBack(before, after, lineIds, qty);
    if (check.ok) break;
  }
  const id = await audit(env, { ...base, action: "approve", http_status: res.status, readback: check.ok ? "ok" : "failed", detail: { change, quantities: check.quantities, problems: check.problems, totals_recalculated_by_halo: check.derived, lines_before: slimLines(before), lines_after: slimLines(after) } });
  if (check.ok) await decide("approved", qty);
  return { dry_run: false, wrote: true, audit_id: id, http_status: res.status, readback_ok: check.ok, problems: check.problems, quantities: check.quantities, lines_after: slimLines(after) };
}

// ---- monthly run (cron): reads only, in batches, then one email -----------------------------------
async function monthlyRun(env: Env, when: Date): Promise<void> {
  await db(env);
  const runId = when.toISOString().slice(0, 7);
  await env.DB.prepare("INSERT OR IGNORE INTO runs (run_id, started_at) VALUES (?, ?)").bind(runId, now()).run();
  const run = await env.DB.prepare("SELECT * FROM runs WHERE run_id = ?").bind(runId).first<{ completed_at: string; email_sent_at: string }>();
  if (run?.email_sent_at) return;
  const inHalo = !!(env.HALO_ONOFF_FIELD ?? "").trim();
  const todo = (await env.DB.prepare(`SELECT c.* FROM clients c LEFT JOIN comparisons k ON k.halo_client_id = c.halo_client_id WHERE ${inHalo ? "1=1" : "c.enabled = 1"} AND (k.run_id IS NULL OR k.run_id <> ?) ORDER BY c.name LIMIT ?`)
    .bind(runId, Math.max(1, Math.min(15, num(env.CRON_BATCH_SIZE, 12)))).all<Client>()).results;
  for (const c of todo) await refreshClient(env, c, runId);
  const left = await env.DB.prepare(`SELECT COUNT(*) AS n FROM clients c LEFT JOIN comparisons k ON k.halo_client_id = c.halo_client_id WHERE ${inHalo ? "1=1" : "c.enabled = 1"} AND (k.run_id IS NULL OR k.run_id <> ?)`).bind(runId).first<{ n: number }>();
  if ((left?.n ?? 0) > 0) return; // the next firing carries on
  await env.DB.prepare("UPDATE runs SET completed_at = ? WHERE run_id = ? AND completed_at = ''").bind(now(), runId).run();
  const s = (await state(env, "")) as { clients: Array<{ state: string; changed: boolean }> };
  const on = s.clients.filter((c) => c.state !== "off");
  const text = [`The ${runId} user-count comparison is ready for review.`, "", `Clients checked: ${on.length}`, `With a change to review: ${on.filter((c) => c.changed).length}`, `Needing attention (error or setup): ${on.filter((c) => c.state === "error" || c.state === "needs_setup").length}`, "", `Review and approve: ${env.APP_URL}`, "", "Nothing has been changed in Halo. Changes are made only when a reviewer approves them on the page."].join("\n");
  try {
    await sendMail(env, `User counts ready for review (${runId})`, text);
    await env.DB.prepare("UPDATE runs SET email_sent_at = ?, email_error = '' WHERE run_id = ?").bind(now(), runId).run();
  } catch (e) {
    await env.DB.prepare("UPDATE runs SET email_error = ? WHERE run_id = ?").bind((e as Error).message.slice(0, 400), runId).run();
  }
}

// ---- HTTP -----------------------------------------------------------------------------------------
const SEC = { "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...SEC } });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (!reviewers(env).length) return new Response("Not configured: REVIEWER_EMAILS is empty.", { status: 503, headers: SEC });
      if (p === "/auth/login" && req.method === "GET") return login(env);
      if (p === "/auth/callback" && req.method === "GET") return callback(req, env);
      if (p === "/auth/logout") return logout();

      const email = await sessionEmail(req, env);
      if (!email) {
        if (req.method === "GET" && !p.startsWith("/api/")) return new Response(null, { status: 302, headers: { Location: "/auth/login", ...SEC } });
        return json({ error: "Your session has ended. Reload the page to sign in again." }, 401);
      }

      if (p.startsWith("/api/")) {
        await db(env);
        if (req.method === "GET" && p === "/api/state") return json(await state(env, email));
        if (req.method === "GET" && p === "/api/history") {
          const rows = (await env.DB.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT ?").bind(Math.min(500, num(url.searchParams.get("limit") ?? undefined, 200))).all()).results;
          return json({ entries: rows.map((r: any) => ({ ...r, line_ids: JSON.parse(r.line_ids), detail: JSON.parse(r.detail) })) });
        }
        if (req.method !== "POST") return json({ error: "Not found" }, 404);
        // A POST must come from this page: same origin, JSON body.
        if (req.headers.get("Origin") !== url.origin || !(req.headers.get("Content-Type") ?? "").startsWith("application/json")) return json({ error: "Refused: the request did not come from this page." }, 403);
        const b = (await req.json().catch(() => null)) as any;
        if (!b || typeof b !== "object") return json({ error: "Bad request" }, 400);
        if (p === "/api/refresh") { // one client per request: a failure never blocks the others
          const c = await getClient(env, Number(b.client_id));
          if (!c) return json({ error: "Unknown client" }, 404);
          await refreshClient(env, c);
          return json({ ok: true });
        }
        if (p === "/api/skip") {
          const c = await getClient(env, Number(b.client_id));
          const k = c && (await getComparison(env, c.halo_client_id));
          if (!c || !k) return json({ error: "Unknown client" }, 404);
          await env.DB.prepare("UPDATE comparisons SET decision = 'skipped', decided_by = ?, decided_at = ?, decided_qty = NULL WHERE halo_client_id = ?").bind(email, now(), c.halo_client_id).run();
          const id = await audit(env, { reviewer: email, action: "skip", client: c, old_qty: k.current_qty, new_qty: k.new_qty });
          return json({ ok: true, audit_id: id });
        }
        if (p === "/api/approve") return json(await approve(env, email, b));
        return json({ error: "Not found" }, 404);
      }

      if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: SEC });
      const asset = await env.ASSETS.fetch(req);
      const h = new Headers(asset.headers);
      for (const [k, v] of Object.entries(SEC)) h.set(k, v);
      return new Response(asset.body, { status: asset.status, headers: h });
    } catch (e) {
      if (e instanceof Refusal) return json({ error: e.message }, e.status);
      console.error("request failed", p, (e as Error).message);
      return p.startsWith("/api/") ? json({ error: (e as Error).message.slice(0, 500) }, 500) : new Response("Something went wrong. Try again.", { status: 500, headers: SEC });
    }
  },
  async scheduled(ctrl: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(monthlyRun(env, new Date(ctrl.scheduledTime)).catch((e) => console.error("monthly run failed", (e as Error).message)));
  },
};
