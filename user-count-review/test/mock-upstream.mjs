// A stand-in for Halo and CIPP, for running the Worker locally (wrangler dev) without touching
// either one. Serves a template and a user list from JSON files and keeps "writes" in memory.
//   node test/mock-upstream.mjs            (fixtures in test/fixtures, port 8799)
//   TEMPLATE=path USERS=path TENANTS=path PORT=8799 MISBEHAVE=price node test/mock-upstream.mjs
// MISBEHAVE=price makes the fake Halo also change a price on write, to see the read-back fail.
// How to run the whole thing is in the README ("Run it locally").
import http from "node:http";
import { readFileSync } from "node:fs";
const here = new URL("./fixtures/", import.meta.url);
const load = (env, name) => JSON.parse(readFileSync(process.env[env] || new URL(name, here), "utf8"));
const tpl = load("TEMPLATE", "template.json"), users = load("USERS", "users.json"), tenants = load("TENANTS", "tenants.json");
const send = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    const key = `${req.method} ${u.pathname}`;
    if (key === "POST /auth/token" || key === "POST /cipp-token") return send(res, 200, { access_token: "mock-token", expires_in: 3600 });
    if (req.headers.authorization !== "Bearer mock-token") return send(res, 401, { error: "no token" });
    if (key === `GET /api/RecurringInvoice/${tpl.id}`) return send(res, 200, tpl);
    if (key === `GET /api/Client/${tpl.client_id}`) return send(res, 200, { id: tpl.client_id, name: tpl.client_name, customfields: [] });
    if (key === "GET /api/ListTenants") return send(res, 200, tenants);
    if (key === "GET /api/ListUsers") return send(res, 200, users);
    if (key === "POST /api/RecurringInvoice") {
      const [item] = JSON.parse(raw);
      console.log(`WRITE template ${item.id}: ${item.lines.length} lines, qty ${item.lines.map((l) => `${l.id}=${l.qty_order}`).join(" ")}`);
      if (item.id !== tpl.id) return send(res, 400, { error: "unknown template" });
      for (const l of item.lines) {
        const mine = tpl.lines.find((x) => x.id === l.id);
        if (!mine) continue;
        mine.qty_order = l.qty_order;
        mine.net_amount = mine.qty_order * mine.unit_price;
        if ("total_price" in mine) mine.total_price = mine.net_amount;
      }
      if (process.env.MISBEHAVE === "price") tpl.lines[0].unit_price += 1;
      tpl.total = tpl.lines.reduce((t, l) => t + (l.net_amount || 0), 0);
      tpl.last_modified = new Date().toISOString();
      tpl.change_seq = (tpl.change_seq || 0) + 1;
      return send(res, 201, tpl);
    }
    send(res, 404, { error: `mock has no ${key}` });
  });
}).listen(Number(process.env.PORT || 8799), "127.0.0.1", () => console.log(`mock Halo + CIPP on http://127.0.0.1:${process.env.PORT || 8799}`));
