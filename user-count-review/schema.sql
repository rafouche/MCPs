-- user-count-review tables. The Worker runs these statements itself (CREATE ... IF NOT EXISTS,
-- INSERT OR IGNORE) the first time it touches the database, so this file is the reference copy.
CREATE TABLE IF NOT EXISTS clients (
  halo_client_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,          -- 1 = on. Ignored once HALO_ONOFF_FIELD is set.
  mode TEXT NOT NULL DEFAULT 'automatic',      -- 'automatic' (count from M365) or 'manual' (typed on the page)
  template_id INTEGER NOT NULL,                -- Halo recurring invoice template id (negative in this tenant)
  tenant_domain TEXT NOT NULL DEFAULT ''       -- the tenant's domain as CIPP lists it; empty for manual clients
);
CREATE TABLE IF NOT EXISTS comparisons (
  halo_client_id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL DEFAULT '',
  refreshed_at TEXT NOT NULL,
  state TEXT NOT NULL,                         -- ok | off | needs_setup | error
  message TEXT NOT NULL DEFAULT '',
  current_qty REAL, new_qty REAL, rate REAL,
  disabled_licensed INTEGER, disabled_users TEXT NOT NULL DEFAULT '[]',
  billable_line_id INTEGER, seat_line_id INTEGER, seat_qty REAL,
  decision TEXT NOT NULL DEFAULT '',           -- '' | approved | skipped | dry_run
  decided_by TEXT NOT NULL DEFAULT '', decided_at TEXT NOT NULL DEFAULT '', decided_qty REAL
);
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY, started_at TEXT NOT NULL,
  completed_at TEXT NOT NULL DEFAULT '', email_sent_at TEXT NOT NULL DEFAULT '', email_error TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL, reviewer TEXT NOT NULL, action TEXT NOT NULL,   -- approve | approve_dry_run | skip | write_failed | write_refused
  halo_client_id INTEGER, client_name TEXT, template_id INTEGER,
  line_ids TEXT NOT NULL DEFAULT '[]', old_qty REAL, new_qty REAL,
  dry_run INTEGER NOT NULL DEFAULT 0, http_status INTEGER,
  readback TEXT NOT NULL DEFAULT '',            -- ok | failed | not_run
  detail TEXT NOT NULL DEFAULT '{}'             -- JSON: line quantities before/after, problems. Never tokens.
);
INSERT OR IGNORE INTO clients (halo_client_id, name, enabled, mode, template_id, tenant_domain)
  VALUES (69, 'SJP Law Firm, LLC', 1, 'automatic', -62, 'sjplawfirm.com');
