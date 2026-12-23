"use strict";
// Page logic. All data comes from this app's own /api routes; every one needs the sign-in cookie.
var S = null;         // last /api/state
var busy = false;
var TEST = new URLSearchParams(location.search).get("test") === "1"; // shows "Test write" on unchanged rows
var $ = function (id) { return document.getElementById(id); };
var money = function (n) { return (n < 0 ? "-" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
var signed = function (n) { return (n > 0 ? "+" : "") + n; };
function el(tag, attrs, kids) {
  var e = document.createElement(tag);
  Object.keys(attrs || {}).forEach(function (k) { if (k === "text") e.textContent = attrs[k]; else if (k === "on") e.addEventListener("click", attrs[k]); else e.setAttribute(k, attrs[k]); });
  (kids || []).forEach(function (c) { if (c) e.appendChild(c); });
  return e;
}
async function api(path, body) {
  var res = await fetch(path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
  if (res.status === 401) { location.reload(); throw new Error("Signing in again"); }
  var data = await res.json().catch(function () { return { error: "The server sent an unreadable answer (HTTP " + res.status + ")" }; });
  if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
  return data;
}
function banner(text, err) { var b = $("banner"); b.hidden = !text; b.textContent = text || ""; b.className = "banner" + (err ? " err" : ""); }
function showResult(title, text, body, err) {
  $("result").hidden = false; $("result").className = err ? "err" : "";
  $("result-title").textContent = title; $("result-text").textContent = text;
  $("result-body").hidden = !body; $("result-body").textContent = body ? JSON.stringify(body, null, 2) : "";
}
function newQty(c) {
  if (c.mode !== "manual") return c.new_qty;
  var i = document.querySelector('input[data-id="' + c.id + '"]');
  var v = i && i.value.trim() !== "" ? Number(i.value) : NaN;
  return Number.isInteger(v) && v > 0 ? v : null;
}
function over(c, q) { return Math.abs(q - c.current_qty) > Math.max(Math.abs(c.current_qty) * S.threshold.percent / 100, S.threshold.users); }
function pending(c) { // may this row still be approved?
  if (c.state !== "ok" || c.current_qty == null) return false;
  var q = newQty(c);
  if (q == null) return false;
  var seatOff = c.seat_qty != null && c.seat_qty !== q;
  return (q !== c.current_qty || seatOff) && c.decision !== "approved" && c.decision !== "skipped";
}
function render() {
  $("user").textContent = S.user;
  banner(S.dry_run ? "Dry-run mode is on: Approve shows exactly what would be sent to Halo and changes nothing." : "", false);
  $("rule").textContent = "A change of more than " + S.threshold.percent + "% or " + S.threshold.users + " users (whichever is larger) is flagged and must be approved on its own.";
  var typed = {};
  document.querySelectorAll("input.qty").forEach(function (i) { typed[i.dataset.id] = i.value; });
  var tb = $("rows"); tb.textContent = "";
  S.clients.forEach(function (c) {
    if (c.state === "off") return;
    var manual = c.mode === "manual";
    var q = manual ? (typed[c.id] !== undefined && typed[c.id] !== "" && Number.isInteger(Number(typed[c.id])) ? Number(typed[c.id]) : null) : c.new_qty;
    var has = c.state === "ok" && c.current_qty != null;
    var diff = has && q != null ? q - c.current_qty : null;
    var seatOff = has && q != null && c.seat_qty != null && c.seat_qty !== q;
    var changed = diff !== null && (diff !== 0 || seatOff);
    var warn = changed && over(c, q);
    var bad = c.state === "error" || c.state === "needs_setup";
    var pill, cls = "";
    if (c.state === "not_loaded") pill = ["Not loaded yet", ""];
    else if (c.state === "needs_setup") pill = ["Needs setup", "bad"];
    else if (c.state === "error") pill = ["Error", "bad"];
    else if (c.decision === "approved") pill = ["Approved", "done"];
    else if (c.decision === "skipped") pill = ["Skipped", ""];
    else if (manual && q == null) pill = ["Enter a count", "change"];
    else if (!changed) pill = ["No change", ""];
    else if (warn) pill = ["Large change", "warn"];
    else pill = [c.decision === "dry_run" ? "Dry run shown" : "Change to review", "change"];
    if (bad) cls = "bad"; else if (warn && pill[1] === "warn") cls = "warn"; else if (!changed && !(manual && q == null)) cls = "same";
    var status = el("td", {}, [el("span", { class: "pill " + pill[1], text: pill[0] })]);
    if (c.message) status.appendChild(el("span", { class: "msg", text: c.message }));
    if (warn && pill[1] === "warn") status.appendChild(el("span", { class: "msg warn", text: "Over the threshold. Check before approving." }));
    if (seatOff && diff === 0) status.appendChild(el("span", { class: "msg warn", text: "Acronis seat line is " + c.seat_qty + " and would be set to " + q + "." }));
    if (c.decided_by) status.appendChild(el("span", { class: "sub", text: c.decided_by + ", " + new Date(c.decided_at).toLocaleString() }));
    var newCell = el("td", { class: "n" });
    if (manual && has) { var inp = el("input", { class: "qty", type: "number", min: "1", step: "1", "data-id": String(c.id), "aria-label": "New count for " + c.name }); inp.value = typed[c.id] || ""; inp.addEventListener("change", render); newCell.appendChild(inp); }
    else newCell.textContent = q == null ? "" : String(q);
    var act = el("td", { class: "act" });
    if (has && changed && c.decision !== "approved" && c.decision !== "skipped") {
      act.appendChild(el("button", { text: "Skip", on: function () { skip(c); } }));
      act.appendChild(el("button", { class: "primary", text: "Approve", on: function () { approveOne(c); } }));
    } else if (TEST && has && q != null && !changed) act.appendChild(el("button", { text: "Test write (same quantity)", on: function () { approveOne(c, true); } }));
    var dis = el("td", { class: "n", text: c.disabled_licensed == null ? "" : String(c.disabled_licensed) });
    if (c.disabled_users && c.disabled_users.length) dis.title = c.disabled_users.join("\n");
    tb.appendChild(el("tr", { class: cls }, [
      el("td", {}, [document.createTextNode(c.name), el("span", { class: "sub", text: (manual ? "Manual count" : c.tenant_domain) + " · template " + c.template_id })]),
      el("td", { class: "n", text: c.current_qty == null ? "" : String(c.current_qty) }), newCell,
      el("td", { class: "n", text: diff === null ? "" : signed(diff) }),
      el("td", { class: "n", text: c.rate == null ? "" : money(c.rate) }),
      el("td", { class: "n", text: diff === null || c.rate == null ? "" : money(diff * c.rate) }),
      dis, status, act,
    ]));
  });
  if (!tb.children.length) tb.appendChild(el("tr", {}, [el("td", { colspan: "9", class: "muted", text: "No clients are switched on." })]));
  $("approve-all").disabled = busy || !bulkList().length;
  $("refresh").disabled = busy;
}
function bulkList() { return S.clients.filter(function (c) { return pending(c) && !over(c, newQty(c)); }); }
async function load() { S = await api("/api/state"); render(); }
async function refreshAll() {
  if (busy) return;
  busy = true; render();
  var list = S.clients.slice(), done = 0, failed = 0;
  async function worker() {
    for (var c = list.shift(); c; c = list.shift()) {
      try { await api("/api/refresh", { client_id: c.id }); } catch (e) { failed++; }
      $("progress").textContent = "Refreshing " + (++done) + " of " + S.clients.length + "...";
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  busy = false;
  $("progress").textContent = failed ? failed + " client(s) could not be refreshed. Try again." : "Counts refreshed " + new Date().toLocaleTimeString() + ".";
  await load();
}
function confirmBox(text) {
  return new Promise(function (resolve) {
    var d = $("confirm"); $("confirm-text").textContent = text;
    $("confirm-yes").onclick = function () { d.close(); resolve(true); };
    $("confirm-no").onclick = function () { d.close(); resolve(false); };
    d.oncancel = function () { resolve(false); };
    d.showModal();
  });
}
async function send(c, bulk, noop) {
  return api("/api/approve", { client_id: c.id, qty: newQty(c), seen_current: c.current_qty, bulk: !!bulk, noop_test: !!noop });
}
function describe(c, r) {
  if (r.dry_run) return showResult("Dry run: " + c.name, "Nothing was written. This is the exact request Approve would send to Halo (" + r.lines_sent + " lines, quantity set on " + r.change.length + "). Audit entry #" + r.audit_id + ".", { change: r.change, request: r.request }, false);
  if (r.readback_ok) return showResult("Approved: " + c.name, "Halo accepted the change (HTTP " + r.http_status + ") and the read-back confirms only the quantities changed. Audit entry #" + r.audit_id + ".", { quantities: r.quantities, lines_after: r.lines_after }, false);
  showResult("Check this template in Halo: " + c.name, "Halo accepted the write (HTTP " + r.http_status + ") but the read-back found something unexpected. Audit entry #" + r.audit_id + ".", { problems: r.problems, quantities: r.quantities }, true);
}
async function approveOne(c, noop) {
  if (busy) return;
  var q = newQty(c);
  var text = noop ? "Test write for " + c.name + ": send the quantity it already has (" + q + ")?" : "Approve " + c.name + ": change " + c.current_qty + " to " + q + " users (" + money((q - c.current_qty) * c.rate) + " per month)?" + (over(c, q) ? " This is a large change." : "");
  if (!(await confirmBox(text + (S.dry_run ? " Dry run: nothing will be written." : "")))) return;
  busy = true; render();
  try { describe(c, await send(c, false, noop)); } catch (e) { showResult("Not approved: " + c.name, e.message, null, true); }
  busy = false; await load();
}
async function approveAll() {
  if (busy) return;
  var list = bulkList();
  var total = list.reduce(function (t, c) { return t + (newQty(c) - c.current_qty) * c.rate; }, 0);
  var held = S.clients.filter(function (c) { return pending(c) && over(c, newQty(c)); }).length;
  if (!(await confirmBox("Approve " + list.length + " client" + (list.length === 1 ? "" : "s") + " for a total change of " + money(total) + " per month?" + (held ? " " + held + " large change(s) are not included and must be approved one at a time." : "") + (S.dry_run ? " Dry run: nothing will be written." : "")))) return;
  busy = true; render();
  var out = [];
  for (var i = 0; i < list.length; i++) { // one at a time: a failed client never blocks the others
    var c = list[i];
    $("progress").textContent = "Approving " + (i + 1) + " of " + list.length + "...";
    try { var r = await send(c, true, false); out.push({ client: c.name, result: r.dry_run ? "dry run, nothing written" : r.readback_ok ? "approved" : "WRITTEN, BUT CHECK IN HALO", audit_id: r.audit_id, change: r.change, problems: r.problems }); }
    catch (e) { out.push({ client: c.name, result: "FAILED", error: e.message }); }
  }
  var bad = out.filter(function (o) { return o.result === "FAILED" || o.result.indexOf("CHECK") >= 0; }).length;
  $("progress").textContent = "";
  showResult("Approve all: " + (out.length - bad) + " of " + out.length + " done", bad ? bad + " client(s) need attention. See below." : "", out, bad > 0);
  busy = false; await load();
}
async function skip(c) {
  if (busy) return;
  try { await api("/api/skip", { client_id: c.id }); } catch (e) { showResult("Could not skip " + c.name, e.message, null, true); }
  await load();
}
async function history() {
  var tb = $("hist"); tb.textContent = "";
  var names = { approve: "Approved", approve_dry_run: "Approve (dry run)", skip: "Skipped", write_failed: "Write failed" };
  (await api("/api/history")).entries.forEach(function (e) {
    var tr = el("tr", { class: e.action === "write_failed" || e.readback === "failed" ? "bad" : "" }, [
      el("td", { text: new Date(e.at).toLocaleString() }), el("td", { text: e.reviewer }), el("td", { text: e.client_name }),
      el("td", { text: names[e.action] || e.action }), el("td", { class: "n", text: e.old_qty == null ? "" : String(e.old_qty) }), el("td", { class: "n", text: e.new_qty == null ? "" : String(e.new_qty) }),
      el("td", { text: String(e.template_id) }), el("td", { text: e.line_ids.join(", ") }), el("td", { text: e.http_status == null ? "" : "HTTP " + e.http_status }),
      el("td", { text: e.readback === "ok" ? "Only quantities changed" : e.readback === "failed" ? "Unexpected change" : "" }),
    ]);
    tr.title = JSON.stringify(e.detail, null, 1).slice(0, 1500);
    tb.appendChild(tr);
  });
  if (!tb.children.length) tb.appendChild(el("tr", {}, [el("td", { colspan: "10", class: "muted", text: "Nothing yet." })]));
}
function tab(which) {
  $("review").hidden = which !== "review"; $("history").hidden = which !== "history";
  $("tab-review").className = "tab" + (which === "review" ? " on" : ""); $("tab-history").className = "tab" + (which === "history" ? " on" : "");
  if (which === "history") history().catch(function (e) { banner(e.message, true); });
}
$("refresh").addEventListener("click", refreshAll);
$("approve-all").addEventListener("click", approveAll);
$("tab-review").addEventListener("click", function () { tab("review"); });
$("tab-history").addEventListener("click", function () { tab("history"); });
load().then(function () { if (S.clients.some(function (c) { return c.state === "not_loaded"; })) return refreshAll(); }).catch(function (e) { banner(e.message, true); });
