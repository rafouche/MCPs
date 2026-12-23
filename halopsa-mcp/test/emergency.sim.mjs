// Emergency paging simulation (2026-11-09): escalate_emergency and emergency_follow_up against a mock Halo.
// Run:  npx esbuild src/index.ts --bundle --format=esm --platform=neutral --outfile=test/.emergency-worker.mjs && node test/emergency.sim.mjs
// Checks: page before acknowledgment, the previous on-call as fallback, wording by result, Critical + Follow Up
// Needed when nobody was paged, the next-run / 30 / 60 minute re-pages, stop on a human action, once per ticket.
import worker from "./.emergency-worker.mjs";
const H = "https://halo.test";
function mkHalo({ shifts, failPageTo = [], actions = [], failAck = false, vip = false, disabled = [], list = [], listActions = {} }) {
  const st = { actions: [...actions], posts: [], ticketUpdates: [], failAck };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url); const m = (init.method || "GET").toUpperCase();
    const j = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
    if (u.pathname === "/auth/token") return j({ access_token: "t" });
    const p = u.pathname.replace(/^\/api/, "");
    if (m === "GET" && p === "/Tickets/500") return j({ id: 500, user_name: "Dana Smith", client_name: "Acme", summary: "Server down", emailtolist: "dana@acme.test", hasbeenclosed: false, client_id: 77, status_id: 1 });
    if (m === "GET" && p === "/Client/77") return j({ id: 77, is_vip: vip });
    if (m === "GET" && p === "/Tickets") return j({ tickets: list });
    if (m === "GET" && p === "/Actions" && u.searchParams.get("ticket_id") !== "500") return j({ actions: listActions[u.searchParams.get("ticket_id")] ?? [] });
    if (m === "GET" && p === "/Actions") return j({ actions: st.actions });
    if (m === "GET" && p === "/Appointment") { const a = u.searchParams.get("start_date"), b = u.searchParams.get("end_date"); return j(shifts.filter(x => x.end_date.slice(0, 10) >= a && x.start_date.slice(0, 10) <= b)); }
    if (m === "GET" && p.startsWith("/Agent/")) { const id = +p.split("/")[2]; return j({ email: `agent${id}@altec.test`, sms: id === 7 ? "(417) 555-0101" : "", isdisabled: disabled.includes(id) }); }
    if (m === "GET" && p === "/Status") return j([{ id: 9, name: "Follow Up Needed" }, { id: 4, name: "Waiting on client" }]);
    if (m === "POST" && p === "/Actions") {
      const b = JSON.parse(init.body)[0];
      if (b.emailto && failPageTo.includes(b.emailto)) return new Response("boom", { status: 500 });
      if (!b.emailto && !b.hiddenfromuser && st.failAck) return new Response("Please complete the contact", { status: 400 });
      st.pages = (st.pages ?? []).concat(b.emailto ? [b] : []);
      const a = { id: 100 + st.actions.length, datetime: new Date().toISOString().slice(0, 19), who: "Allie", who_type: 1, actionby_application_id: "Claude", ...b };
      st.actions.unshift(a); st.posts.push(b.emailto ? `PAGE->${b.emailto}` : b.hiddenfromuser ? `NOTE:${b.note.slice(0, 60)}` : `ACK:${b.note.split("\n")[2]}`);
      return j([a]);
    }
    if (m === "POST" && p === "/Tickets") { st.ticketUpdates.push(JSON.parse(init.body)[0]); return j([{}]); }
    return new Response(`unmocked ${m} ${p}`, { status: 404 });
  };
  return st;
}
async function call(name, args) {
  const env = { HALO_BASE_URL: H, HALO_CLIENT_ID: "x", HALO_CLIENT_SECRET: "y", HALO_TENANT: "z" };
  const r = await worker.fetch(new Request("https://w.test/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }), env, {});
  const t = await r.text(); const d = JSON.parse(t.replace(/^data: /m, ""));
  return d.result?.content?.[0]?.text ?? JSON.stringify(d);
}
const iso = (ms) => new Date(Date.now() + ms).toISOString().replace("Z", "");
const now = Date.now(), hr = 3600e3;
const shift = (id, agent, s, e) => ({ id, type: 4, shift_type_id: 1, agent_id: agent, agent_name: `Agent${agent}`, subject: "On-call", start_date: new Date(now + s).toISOString().slice(0, 19), end_date: new Date(now + e).toISOString().slice(0, 19) });
const args = { ticket_id: 500, issue_summary: "the server is down for everyone", follow_up_status_id: 9, team_id: 2, agent_id: 1 };
let ok = true; const check = (c, msg) => { console.log((c ? "PASS " : "FAIL ") + msg); if (!c) ok = false; };

// A: someone on shift
let st = mkHalo({ shifts: [shift(1, 7, -hr, hr), shift(2, 8, -5 * hr, -hr)] });
let out = JSON.parse(await call("escalate_emergency", args));
check(st.posts[0] === "PAGE->agent7@altec.test" && st.posts[1].startsWith("ACK:"), "A page before ack: " + st.posts.join(" | "));
check(/on-call engineer has been notified and will follow up as soon as possible/.test(out.acknowledgment), "A paged wording");
check(!/escalat/i.test(out.acknowledgment), "A no 'escalated'");
check(!st.ticketUpdates[0].priority_id, "A no Critical when paged");
check(/page=on_call/.test(st.posts[2]), "A audit page=on_call");

// B: nobody on shift -> previous on-call
st = mkHalo({ shifts: [shift(2, 8, -5 * hr, -hr), shift(3, 9, -30 * hr, -20 * hr)] });
out = JSON.parse(await call("escalate_emergency", args));
check(st.posts[0] === "PAGE->agent8@altec.test", "B fallback pages the most recent previous on-call: " + st.posts[0]);
check(out.on_call_alert.list === "fallback" && /notified/.test(out.acknowledgment), "B list=fallback, paged wording");

// C: current page fails -> fallback
st = mkHalo({ shifts: [shift(1, 7, -hr, hr), shift(2, 8, -5 * hr, -hr)], failPageTo: ["agent7@altec.test"] });
out = JSON.parse(await call("escalate_emergency", args));
check(st.posts[0] === "PAGE->agent8@altec.test" && out.on_call_alert.list === "fallback", "C failed page falls back to previous");

// D: no shifts at all -> nobody, not-paged wording, Critical + Follow Up Needed
st = mkHalo({ shifts: [] });
out = JSON.parse(await call("escalate_emergency", { ...args, follow_up_status_id: undefined }));
check(st.posts[0].startsWith("ACK:") && /our team has been alerted and will respond as soon as possible/.test(out.acknowledgment), "D not-paged wording: " + st.posts[0]);
check(!/on-call/.test(out.acknowledgment), "D ack never mentions on-call");
check(st.ticketUpdates[0].priority_id === 1 && st.ticketUpdates[0].status_id === 9, "D Critical + Follow Up Needed: " + JSON.stringify(st.ticketUpdates[0]));
{ const n = st.actions.find(a => /EMERGENCY ACK SENT/.test(a.note)).note; console.log("   audit: " + n); check(/page=none/.test(n) && /NOT paged/.test(n), "D audit says NOT paged"); }

// E: follow-ups
const ackNote = (minsAgo, page) => ({ id: 1, datetime: new Date(now - minsAgo * 60e3).toISOString().slice(0, 19), who: "Allie", who_type: 1, actionby_application_id: "Claude", note: `[EMERGENCY ACK SENT] x page=${page} - ...` });
st = mkHalo({ shifts: [shift(2, 8, -5 * hr, -hr)], actions: [ackNote(10, "none")] });
out = JSON.parse(await call("emergency_follow_up", { ticket_id: 500 }));
check(out.stage === "retry" && out.paged && st.posts[0] === "PAGE->agent8@altec.test", "E retry goes to fallback on next run: " + JSON.stringify(out));
out = JSON.parse(await call("emergency_follow_up", { ticket_id: 500 }));
check(out.stage === null && out.done === false, "E retry runs once");

st = mkHalo({ shifts: [shift(1, 7, -hr, hr), shift(2, 8, -5 * hr, -hr)], actions: [ackNote(20, "on_call")] });
out = JSON.parse(await call("emergency_follow_up", { ticket_id: 500 }));
check(out.stage === null, "F nothing due at 20 min when paged");
st = mkHalo({ shifts: [shift(1, 7, -hr, hr), shift(2, 8, -5 * hr, -hr)], actions: [ackNote(31, "on_call")] });
out = JSON.parse(await call("emergency_follow_up", { ticket_id: 500 }));
check(out.stage === "30min" && st.posts[0] === "PAGE->agent7@altec.test", "F 30 min re-pages current on-call");
out = JSON.parse(await call("emergency_follow_up", { ticket_id: 500 }));
check(out.stage === null, "F 30 min runs once");
st = mkHalo({ shifts: [shift(1, 7, -hr, hr), shift(2, 8, -5 * hr, -hr)], actions: [ackNote(61, "on_call")] });
out = JSON.parse(await call("emergency_follow_up", { ticket_id: 500 }));
check(out.stage === "60min" && out.done && st.posts[0] === "PAGE->agent8@altec.test", "F 60 min pages fallback list, then done");
out = JSON.parse(await call("emergency_follow_up", { ticket_id: 500 }));
check(out.done && !st.posts[1], "F nothing after 60 min");

// G: human touched -> stop
st = mkHalo({ shifts: [shift(1, 7, -hr, hr)], actions: [{ id: 2, datetime: new Date(now - 5 * 60e3).toISOString().slice(0, 19), who: "Erick", who_type: 1, actionby_application_id: "web", outcome: "Private Note" }, ackNote(40, "on_call")] });
out = JSON.parse(await call("emergency_follow_up", { ticket_id: 500 }));
check(out.done && st.posts.length === 0, "G a person acted -> no re-page");

// H: once per ticket still holds
st = mkHalo({ shifts: [], actions: [ackNote(1, "on_call")] });
out = await call("escalate_emergency", args);
check(/already had its emergency acknowledgment/.test(out) && st.posts.length === 0, "H runs once per ticket");
// I: ack fails -> page still out, retry sends ack only, once
st = mkHalo({ shifts: [shift(1, 7, -hr, hr)], failAck: true });
out = JSON.parse(await call("escalate_emergency", args));
check(out.on_call_alert.sent && out.ack_error && out.ack_retry && st.posts[0] === "PAGE->agent7@altec.test", "I page out, ack failed, hint given");
st.failAck = false; st.posts.length = 0;
out = JSON.parse(await call("escalate_emergency", args));
check(out.ack_only_retry && st.posts.length === 2 && st.posts[0].startsWith("ACK:") && /notified/.test(out.acknowledgment) && !st.posts.some(p => p.startsWith("PAGE")), "I retry sends only the ack: " + st.posts.map(p => p.slice(0, 30)).join(" | "));
out = await call("escalate_emergency", args);
check(/already had its emergency acknowledgment/.test(out) && st.posts.length === 2, "I retry runs once");

// J: whole rotation (2026-12-22)
const day = 24 * hr;
const rota = [shift(1, 7, -day, 6 * day), shift(2, 8, -8 * day, -day), shift(3, 9, 6 * day, 13 * day), shift(4, 10, -22 * day, -15 * day), shift(5, 11, -60 * day, -50 * day), shift(6, 8, 13 * day, 20 * day), shift(7, 12, 20 * day, 27 * day)];
const R = { ticket_id: 500, whole_rotation: true, rotation_after_minutes: 15 };
st = mkHalo({ shifts: rota, disabled: [12], actions: [ackNote(14, "on_call")] });
out = JSON.parse(await call("emergency_follow_up", R));
check(out.stage === null && !st.posts.length, "J nothing before the wait is up");
st = mkHalo({ shifts: rota, disabled: [12], actions: [ackNote(16, "on_call")] });
out = JSON.parse(await call("emergency_follow_up", R));
check(out.stage === "rotation1" && out.list === "rotation" && !out.done && st.pages.length === 1, "J one page to the rotation: " + out.to.join(", "));
check(out.to[0] === "agent7@altec.test" && [8, 9, 10].every(n => out.to.includes(`agent${n}@altec.test`)) && out.to.includes("4175550101@altec.text.email") && out.to.length === 5, "J current first, everyone once, not the disabled or long-gone agent");
check(/15 minutes/.test(st.pages[0].note) && /15 min/.test(st.pages[0].emailsubject) && st.ticketUpdates[0].status_id === 1, "J wording says 15 minutes, status put back");
out = JSON.parse(await call("emergency_follow_up", R));
check(out.stage === null && st.pages.length === 1, "J first rotation page runs once");
st = mkHalo({ shifts: rota, actions: [{ ...ackNote(16, "x"), id: 5, note: "[EMERGENCY REPAGE] stage=rotation1" }, ackNote(31, "on_call")] });
out = JSON.parse(await call("emergency_follow_up", R));
check(out.stage === "rotation2" && out.done && out.list === "rotation" && /30 minutes/.test(st.pages[0].note), "J second rotation page at twice the wait, then done");
st = mkHalo({ shifts: rota, actions: [ackNote(6, "none")] });
out = JSON.parse(await call("emergency_follow_up", R));
check(out.stage === "retry" && out.list === "rotation", "J nobody reached at first -> the rotation on the next run");
st = mkHalo({ shifts: rota, failPageTo: ["agent7@altec.test"], actions: [ackNote(16, "on_call")] });
out = JSON.parse(await call("emergency_follow_up", R));
check(out.paged && out.list === "fallback", "J rotation page fails -> still pages somebody: " + out.list);
out = JSON.parse(await call("get_on_call", {}));
check(["Agent7 (email + text)", "Agent8", "Agent9", "Agent10", "Agent12"].every(n => out.rotation.includes(n)), "J get_on_call lists the rotation");

// K: Important Client page
const I = { ticket_id: 500, reason: "important_client", details_for_on_call: "please order a mouse" };
st = mkHalo({ shifts: rota });
out = await call("escalate_emergency", I);
check(/not marked as an Important Client/.test(out) && !st.posts.length, "K refused for any other client, nothing sent");
st = mkHalo({ shifts: rota, vip: true });
out = JSON.parse(await call("escalate_emergency", I));
check(st.posts[0] === "PAGE->agent7@altec.test" && st.pages[0].emailsubject.startsWith("[IMPORTANT CLIENT] Acme: Server down") && !/EMERGENCY/.test(st.pages[0].note), "K pages on-call as Important Client, not as an emergency");
check(/received your request/.test(out.acknowledgment) && !/priority issue/.test(out.acknowledgment), "K plain acknowledgment");
check(st.ticketUpdates.length === 1 && st.ticketUpdates[0].status_id === 1 && !st.ticketUpdates[0].priority_id, "K keeps its status and priority");
{ const n = st.actions.find(a => /EMERGENCY ACK SENT/.test(a.note)); n.datetime = new Date(Date.now() - 31 * 60e3).toISOString().slice(0, 19); st.pages.length = 0; }
out = JSON.parse(await call("emergency_follow_up", { ticket_id: 500, whole_rotation: true }));
check(out.stage === "rotation1" && st.pages[0].emailsubject.startsWith("[IMPORTANT CLIENT REMINDER 30 min]"), "K re-page keeps the Important Client label");

// L: important_client_tickets
const tk = (id, vip, ago, extra = {}) => ({ id, is_vip: vip, client_id: 77, client_name: "Acme", summary: `t${id}`, details: "x", dateoccurred: new Date(now - ago).toISOString().slice(0, 19), ...extra });
st = mkHalo({ shifts: [], list: [tk(601, true, hr), tk(602, false, hr), tk(603, true, 30 * hr), tk(604, true, hr), tk(605, true, hr)], listActions: { 604: [{ who_type: 1, who: "Erick", actionby_application_id: "web", outcome: "Opened" }], 605: [ackNote(5, "on_call")] } });
out = JSON.parse(await call("important_client_tickets", { team_id: 1 }));
check(out.tickets.map(t => t.ticket_id).join() === "601,604,605", "L only recent tickets of Important Clients");
check(!out.tickets[0].staff_involved && out.tickets[1].staff_involved && !out.tickets[1].already_paged && out.tickets[2].already_paged && !out.tickets[2].staff_involved, "L staff-opened and already paged are flagged");
console.log(ok ? "ALL PASS" : "SOME FAILED");
