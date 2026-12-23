// Pure rules: no network, no storage. Everything here is unit-tested (test/core.spec.ts).

// ---- Count rule ---------------------------------------------------------------------------------
// A user counts when at least one license is assigned. Once per user, whatever the SKUs.
// A sign-in-blocked user that still holds a license counts, and is reported separately.
export interface CountResult { count: number; disabledLicensed: number; disabledUsers: string[]; totalUsers: number }
export function countLicensedUsers(users: unknown): CountResult {
  if (!Array.isArray(users)) throw new Error("CIPP did not return a list of users");
  const seen = new Set<string>();
  const disabledUsers: string[] = [];
  let count = 0;
  for (const u of users as Array<Record<string, unknown>>) {
    if (!u || typeof u !== "object") continue;
    const lic = u.assignedLicenses;
    if (!Array.isArray(lic) || !lic.some((l) => l && typeof l === "object" && (l as any).skuId)) continue;
    const name = String(u.userPrincipalName ?? u.mail ?? u.displayName ?? "");
    const key = String(u.id ?? name).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    count++;
    if (u.accountEnabled === false) disabledUsers.push(name || key);
  }
  return { count, disabledLicensed: disabledUsers.length, disabledUsers, totalUsers: users.length };
}

// ---- Threshold ----------------------------------------------------------------------------------
// Flag a change larger than the LARGER of (percent of the current quantity) and (users).
export function exceedsThreshold(current: number, next: number, percent: number, users: number): boolean {
  return Math.abs(next - current) > Math.max((Math.abs(current) * percent) / 100, users);
}

// ---- Template pattern ---------------------------------------------------------------------------
export interface TemplateRule { billableItemId: number; seatItemId: number; clientId: number }
export type TemplateInfo =
  | { ok: true; billableLineId: number; seatLineId: number | null; currentQty: number; seatQty: number | null; rate: number }
  | { ok: false; reason: string };
const itemId = (l: any) => Number(l?._itemid);
export function analyzeTemplate(tpl: any, rule: TemplateRule): TemplateInfo {
  if (!tpl || typeof tpl !== "object") return { ok: false, reason: "Halo returned no template" };
  if (tpl.is_recurring_invoice === false) return { ok: false, reason: "this id is not a recurring invoice template" };
  if (Number(tpl.client_id) !== rule.clientId) return { ok: false, reason: `the template belongs to Halo client ${tpl.client_id}, not ${rule.clientId}` };
  if (!Array.isArray(tpl.lines)) return { ok: false, reason: "Halo returned the template without its lines" };
  if (tpl.lines.some((l: any) => !Number.isInteger(Number(l?.id)) || Number(l.id) === 0)) return { ok: false, reason: "a template line has no id" };
  const billable = tpl.lines.filter((l: any) => itemId(l) === rule.billableItemId);
  if (billable.length !== 1) return { ok: false, reason: `the template has ${billable.length} lines for item ${rule.billableItemId}; it must have exactly one` };
  const seats = tpl.lines.filter((l: any) => itemId(l) === rule.seatItemId);
  if (seats.length > 1) return { ok: false, reason: `the template has ${seats.length} lines for item ${rule.seatItemId}; it may have at most one` };
  const qty = Number(billable[0].qty_order), rate = Number(billable[0].unit_price);
  if (!Number.isFinite(qty) || !Number.isFinite(rate)) return { ok: false, reason: "the billable line has no quantity or price" };
  return { ok: true, billableLineId: Number(billable[0].id), seatLineId: seats.length ? Number(seats[0].id) : null, currentQty: qty, seatQty: seats.length ? Number(seats[0].qty_order) : null, rate };
}

// ---- The write ----------------------------------------------------------------------------------
// The complete line set goes back, every line as Halo returned it, with qty_order changed on the
// target lines only. Never a partial list. Halo's POST takes a JSON array.
export function buildWriteBody(tpl: any, targetLineIds: number[], qty: number): Array<{ id: number; lines: any[] }> {
  const ids = new Set(targetLineIds);
  const found = tpl.lines.filter((l: any) => ids.has(Number(l.id))).length;
  if (found !== ids.size) throw new Error("a target line is not on the template");
  return [{ id: Number(tpl.id), lines: tpl.lines.map((l: any) => (ids.has(Number(l.id)) ? { ...l, qty_order: qty } : l)) }];
}

// ---- Read-back check ----------------------------------------------------------------------------
// After the write the template is read again and compared field by field with the copy read
// before it. Allowed to differ: qty_order on the target lines, the totals Halo works out from a
// quantity (target lines and header), and Halo's own change stamps. Anything else is a problem.
const VOLATILE = new Set(["last_modified", "change_seq", "last_change_agent"]);
const HEADER_DERIVED = /^(total|tax_total|revenue|amountdue|composite_tax_total(\..*)?)$/;
const LINE_DERIVED = /^(net_amount|net_amount_converted|net_total|total_net_total|total_price|total_price_converted|total_price_monthly_converted|total_price_annual_converted|total_price_yearone_converted|total_cost_converted|total_tax|total_tax_converted|tax_amount|tax_converted|total_discount|total_discount_converted|taxRuleResult(\..*)?)$/;
const DROP_TOP = new Set(["client", "quickbooks_details", "lines"]); // nested copies of other records, and lines (compared by id below)

function flatten(v: unknown, at: string, out: Map<string, string>): void {
  if (v !== null && typeof v === "object") {
    const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v as object);
    if (!entries.length) out.set(at, Array.isArray(v) ? "[]" : "{}");
    for (const [k, x] of entries) flatten(x, at ? `${at}.${k}` : k, out);
  } else out.set(at, JSON.stringify(v ?? null));
}
function fieldDiff(a: any, b: any, skip?: Set<string>): Array<{ field: string; before: string; after: string }> {
  const fa = new Map<string, string>(), fb = new Map<string, string>();
  for (const [k, v] of Object.entries(a ?? {})) if (!skip?.has(k)) flatten(v, k, fa);
  for (const [k, v] of Object.entries(b ?? {})) if (!skip?.has(k)) flatten(v, k, fb);
  const out: Array<{ field: string; before: string; after: string }> = [];
  for (const k of new Set([...fa.keys(), ...fb.keys()])) {
    const x = fa.get(k) ?? "(absent)", y = fb.get(k) ?? "(absent)";
    if (x !== y) out.push({ field: k, before: x, after: y });
  }
  return out;
}
export interface ReadBack {
  ok: boolean;
  problems: string[];                                   // empty when ok
  quantities: Array<{ line_id: number; before: number; after: number | null }>;
  derived: Array<{ field: string; before: string; after: string }>; // allowed changes, for the log
}
export function verifyReadBack(before: any, after: any, targetLineIds: number[], qty: number): ReadBack {
  const problems: string[] = [];
  const derived: ReadBack["derived"] = [];
  const targets = new Set(targetLineIds);
  if (!after || !Array.isArray(after.lines)) return { ok: false, problems: ["the template could not be read back with its lines"], quantities: [], derived };
  for (const d of fieldDiff(before, after, DROP_TOP)) {
    if (VOLATILE.has(d.field)) continue;
    if (HEADER_DERIVED.test(d.field)) derived.push(d);
    else problems.push(`header field ${d.field} changed: ${d.before} -> ${d.after}`);
  }
  const bl = new Map<number, any>(before.lines.map((l: any) => [Number(l.id), l]));
  const al = new Map<number, any>(after.lines.map((l: any) => [Number(l.id), l]));
  for (const id of bl.keys()) if (!al.has(id)) problems.push(`line ${id} is gone`);
  for (const id of al.keys()) if (!bl.has(id)) problems.push(`line ${id} was added`);
  if (after.lines.length !== al.size) problems.push("the template now has duplicate line ids");
  const quantities: ReadBack["quantities"] = [];
  for (const [id, b] of bl) {
    const a = al.get(id);
    if (!a) continue;
    const isTarget = targets.has(id);
    if (isTarget) {
      quantities.push({ line_id: id, before: Number(b.qty_order), after: a.qty_order === undefined ? null : Number(a.qty_order) });
      if (Number(a.qty_order) !== qty) problems.push(`line ${id} quantity is ${a.qty_order}, expected ${qty}`);
    }
    for (const d of fieldDiff(b, a)) {
      const f = `line ${id} ${d.field}`;
      if (VOLATILE.has(d.field)) continue;
      if (isTarget && d.field === "qty_order") continue; // checked above
      if (isTarget && LINE_DERIVED.test(d.field)) derived.push({ ...d, field: f });
      else problems.push(`${f} changed: ${d.before} -> ${d.after}`);
    }
  }
  for (const id of targets) if (!bl.has(id)) problems.push(`target line ${id} was not on the template before the write`);
  return { ok: problems.length === 0, problems, quantities, derived };
}

export const slimLines = (tpl: any) => (Array.isArray(tpl?.lines) ? tpl.lines.map((l: any) => ({ id: l.id, item: l._itemid, qty_order: l.qty_order, unit_price: l.unit_price, bundled: l.is_bundled_line })) : []);
