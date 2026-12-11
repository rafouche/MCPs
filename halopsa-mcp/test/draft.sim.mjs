// Draft note simulation (2026-12-11, #25325): a note that carries findings and a draft is written as two notes, and an
// approved draft is still found after Halo has stripped the line breaks from a note whose marker sits mid-note.
// Run:  npx esbuild src/index.ts --bundle --format=esm --platform=neutral --outfile=test/.emergency-worker.mjs && node test/draft.sim.mjs
import worker from "./.emergency-worker.mjs";
const H = "https://halo.test";
let st;
function mkHalo(actions = []) {
  st = { actions: [...actions], full: {}, posts: [] };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url); const m = (init.method || "GET").toUpperCase();
    const j = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
    if (u.pathname === "/auth/token") return j({ access_token: "t" });
    const p = u.pathname.replace(/^\/api/, "");
    if (m === "GET" && p === "/Tickets/500") return j({ id: 500, status_id: 35, agent_id: 1, emailtolist: "dana@acme.test" });
    if (m === "GET" && p === "/Actions") return j({ actions: st.actions });
    if (m === "GET" && p.startsWith("/Actions/")) { const id = +p.split("/")[2]; return j(st.full[id] ?? st.actions.find((a) => a.id === id) ?? {}); }
    if (m === "POST" && p === "/Actions") {
      const b = JSON.parse(init.body)[0];
      if (b.id) { const a = st.actions.find((x) => x.id === b.id); Object.assign(a, b); st.posts.push(`EDIT:${b.note.split("\n")[0]}`); return j([a]); }
      const a = { id: 100 + st.actions.length, who: "Allie", who_type: 1, actionby_application_id: "Claude", ...b };
      st.actions.unshift(a); st.posts.push(b.hiddenfromuser ? `NOTE:${b.note.split("\n")[0]}` : `SENT:${b.note}`);
      return j([a]);
    }
    if (m === "POST" && p === "/Tickets") return j([{}]);
    if (m === "DELETE") return j({});
    return new Response(`unmocked ${m} ${p}`, { status: 404 });
  };
}
async function call(name, args) {
  const env = { HALO_BASE_URL: H, HALO_CLIENT_ID: "x", HALO_CLIENT_SECRET: "y", HALO_TENANT: "z" };
  const r = await worker.fetch(new Request("https://w.test/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }), env, {});
  const t = await r.text(); const d = JSON.parse(t.replace(/^data: /m, ""));
  return d.result?.content?.[0]?.text ?? JSON.stringify(d);
}
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` | ${detail}` : ""}`); if (!ok) failed++; };
const draft = "[DRAFT PENDING APPROVAL]\nHi Mark,\n\nA technician will set up the new laptop.\n\nHere to help,\nAllie\n[INTENDED STATUS] Waiting on client\n[INTENDED REMEDIATION] none";
const findings = "Findings (Allie)\n\nRequest: new laptop setup.\n\nChecked:\n- NinjaOne: old laptop online.";

// A: findings and draft in one note -> two notes, the draft on its own, and the write is confirmed.
mkHalo();
let out = JSON.parse(await call("update_ticket_draft_only", { ticket_id: 500, note: findings + "\n\n" + draft }));
check("A combined note is written as two notes", st.posts.length === 2 && st.posts[0] === "NOTE:Findings (Allie)" && st.posts[1] === "NOTE:[DRAFT PENDING APPROVAL]", st.posts.join(" || "));
check("A the draft note starts with its marker", st.actions[0].note.startsWith("[DRAFT PENDING APPROVAL]\nHi Mark"));
check("A the caller is told and the write is confirmed", !!out.note_split && out.verified?.note_confirmed === true, JSON.stringify(out.verified));

// B: a draft alone, and a note with no draft, are written once, unchanged.
mkHalo();
out = JSON.parse(await call("update_ticket_draft_only", { ticket_id: 500, note: draft }));
check("B a draft alone is one note", st.posts.length === 1 && !out.note_split && st.actions[0].note === draft);
mkHalo();
await call("update_ticket_draft_only", { ticket_id: 500, note: findings });
check("B findings alone are one note", st.posts.length === 1 && st.actions[0].note === findings);

// C: #25325 - the old combined note, flattened by Halo in the list; its own record still has the line breaks.
const combined = findings + "\n\n" + draft;
mkHalo([{ id: 7, hiddenfromuser: true, actionby_application_id: "Claude", who_type: 1, note: combined.replace(/\n+/g, "  ") }]);
st.full[7] = { id: 7, hiddenfromuser: true, note: combined.replace(/\n+/g, "  "), note_html: combined.replace(/\n/g, "<br>") };
out = JSON.parse(await call("send_approved_draft", { ticket_id: 500 }));
const sent = st.posts.find((p) => p.startsWith("SENT:")) ?? "";
check("C the approved draft inside a flattened combined note is found and sent", sent.startsWith("SENT:Hi Mark,") && sent.includes("Here to help,\nAllie") && !sent.includes("Findings") && !sent.includes("INTENDED"), sent.slice(0, 80));
check("C the findings stay in the collapsed note", st.actions.find((a) => a.id === 7).note.startsWith("[APPROVED DRAFT]") && st.actions.find((a) => a.id === 7).note.includes("Findings (Allie)"));

// D: a person's note that merely quotes the marker is never treated as a draft.
mkHalo([{ id: 8, hiddenfromuser: true, actionby_application_id: "nethelpdesk-agent-web-application", who_type: 1, note: "see the [DRAFT PENDING APPROVAL] above" }]);
const refused = await call("send_approved_draft", { ticket_id: 500 });
check("D a human note quoting the marker is not sent", refused.includes("found 0") && !st.posts.some((p) => p.startsWith("SENT:")), refused.slice(0, 90));
// E: the marker mentioned mid-sentence in her own note (not on a line of its own) is not a draft either.
mkHalo([{ id: 9, hiddenfromuser: true, actionby_application_id: "Claude", who_type: 1, note: "[PIPELINE NOTE] no valid [DRAFT PENDING APPROVAL] note found" }]);
const refused2 = await call("send_approved_draft", { ticket_id: 500 });
check("E her own note mentioning the marker mid-line is not sent", refused2.includes("found 0") && !st.posts.some((p) => p.startsWith("SENT:")));

console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
