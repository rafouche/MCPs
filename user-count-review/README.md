# user-count-review

A small web page where a reviewer checks each client's licensed Microsoft 365 user count against
the quantity on that client's HaloPSA recurring invoice, and approves or skips the change.

- Counts come from CIPP (read-only). Quantities are written to Halo **only** when a signed-in
  reviewer clicks Approve, and only when `DRY_RUN` is `false`.
- The monthly cron run builds the comparison and emails a link. It never writes to Halo.
- Not an MCP server: no `/mcp`, no tools. Every route needs a Microsoft sign-in.

URL: `https://user-count-review.young-math-a33a.workers.dev`

## Rules the code enforces

| Rule | Where |
|---|---|
| A user counts when it has at least one license. Once per user. Sign-in-blocked users with a license count and are shown separately. Unlicensed users (shared mailboxes included) do not count. | `src/core.ts` `countLicensedUsers` |
| Halo calls are limited to `GET /RecurringInvoice/{id}`, `GET /Client/{id}`, `POST /RecurringInvoice`. Anything else throws before a request is built. | `src/halo.ts` |
| CIPP calls are limited to `GET ListTenants` and `GET ListUsers`. | `src/cipp.ts` |
| A template must have exactly one line for item `2` and at most one for item `1361`, and must belong to the configured Halo client. Otherwise: "Needs setup", no write. | `analyzeTemplate` |
| The write re-reads the template, sends `[{ id, lines }]` with **every** line exactly as Halo returned it, `qty_order` changed on the item `2` line and the item `1361` line (if present). No header fields are sent. | `buildWriteBody`, `approve` in `src/index.ts` |
| After the write the template is read back and compared field by field with the copy from before. Only the target quantities, the totals Halo works out from them, and Halo's change stamps may differ. Anything else shows an error on the page and is logged. | `verifyReadBack` |
| If the quantity in Halo no longer matches what the page showed, the approval is refused. | `approve` |
| A change larger than the larger of `THRESHOLD_PERCENT` and `THRESHOLD_USERS` is flagged, refused in "Approve all changed", and must be approved on its own. | `exceedsThreshold`, `approve` |

## Setup, in order

Do these in order. Steps 1 to 3 produce the values for step 4.

### 1. Entra app registration (sign-in and the notification email)

Entra admin center > App registrations > New registration.

1. Name: `Altec User Count Review`. Supported account types: **Accounts in this organizational directory only**.
2. Redirect URI: platform **Web**, `https://user-count-review.young-math-a33a.workers.dev/auth/callback`.
3. Certificates & secrets > New client secret. Copy the value (this is `ENTRA_CLIENT_SECRET`). Note the expiry date.
4. API permissions:
   - Microsoft Graph > **Delegated**: `openid`, `profile`, `email` (sign-in only; the app reads nothing from Graph as the user).
   - Microsoft Graph > **Application**: `Mail.Send` (the "comparison is ready" email). Skip it if you do not want the email.
   - Click **Grant admin consent**.
5. `Mail.Send` as an application permission can send as any mailbox. Limit it to the one sending mailbox
   (Exchange Online PowerShell):

   ```powershell
   # A mail-enabled security group holding only the sending mailbox
   New-DistributionGroup -Name "UserCountReview-Senders" -Type Security -Members billing-notify@yourdomain.com
   New-ApplicationAccessPolicy -AppId <Application (client) ID> -PolicyScopeGroupId UserCountReview-Senders -AccessRight RestrictAccess -Description "user-count-review may send only as this mailbox"
   Test-ApplicationAccessPolicy -AppId <Application (client) ID> -Identity billing-notify@yourdomain.com   # Granted
   Test-ApplicationAccessPolicy -AppId <Application (client) ID> -Identity someone.else@yourdomain.com     # Denied
   ```

   Microsoft is replacing application access policies with RBAC for Applications in Exchange Online; either works.
   Check Microsoft's current guidance before choosing.
6. Recommended second lock: Enterprise applications > Altec User Count Review > Properties > **Assignment required = Yes**,
   then Users and groups > add the reviewers. Entra then refuses everyone else before the app's own list is even checked.
7. Note the **Application (client) ID** and **Directory (tenant) ID** from the Overview page.

Conditional Access applies to this sign-in like any other app (MFA, compliant device).

### 2. CIPP API client (read-only)

Use a new, dedicated client. Do not reuse the one `cipp-mcp` holds if that one can write.
Steps are from CIPP's documentation (docs.cipp.app > CIPP > Integrations > CIPP-API, read 2026-12-14):

1. CIPP > Integrations > **CIPP-API**.
2. Actions > **Create New Client**. App name: `user-count-review`.
3. Turn **Enabled** on. Role: **readonly**. Leave "MCP Access Allowed" off.
4. Submit, and copy the **Application secret** when it is shown (it is shown once).
5. Actions > **Save to Azure**. The client does not work until this is done; allow a few minutes.
6. From the same page note: **API URL** (without `/api`), **Tenant ID**, and the client's **Application (client) ID**.

Authentication is CIPP's documented client-credentials flow: `POST https://login.microsoftonline.com/{Tenant ID}/oauth2/v2.0/token`
with `scope=api://{client id}/.default`. If the first sign-in returns 400, CIPP's docs say the app registration is
missing its Application ID URI (`api://{client id}`).

The endpoint used is `GET /api/ListUsers?tenantFilter=<tenant default domain>`. CIPP's public docs do not list it
(the full reference is on your instance: CIPP-API page > API Documentation tab). It was checked live on 2026-12-14
through `cipp-mcp`: each user row carries `assignedLicenses` (list of `skuId`) and `accountEnabled`.

### 3. Halo

Nothing to create for the first test. The app uses the same API application as `halopsa-mcp`
(same secret names and values), so its writes appear in Halo as the API agent (Allie, id 17).

**On/off switch in Halo (proposal, create it when ready):**

1. Halo > Configuration > Custom Objects > Custom Fields > **New**, usage **Client**.
2. Type: **Checkbox**. Field name: `UserCountReview` (Halo stores it as `CFUserCountReview`). Label: `Monthly user count review`.
3. Add it to the client details screen so it can be ticked per client.
4. Set `HALO_ONOFF_FIELD` to `CFUserCountReview` in `wrangler.jsonc` and push.

From then on a client is on when that box is ticked, and the `enabled` column in the settings table is ignored.
The app reads `GET /Client/{id}?includedetails=true` and looks for the field by name in `customfields`.
**Not verified yet**: no custom field exists on clients today (`customfields` is empty on client 69), so the
exact shape Halo returns for a ticked checkbox has not been seen. If the field is missing or unreadable the client
shows an error and is never treated as on. Mode, template id and tenant domain stay in the settings table.

### 4. Secrets and config

Secrets (names only; set each with `npx wrangler secret put <NAME>` from this folder, or in the Cloudflare
dashboard as type **Secret**):

| Secret | Value |
|---|---|
| `HALO_BASE_URL` | Same as `halopsa-mcp` |
| `HALO_CLIENT_ID` | Same as `halopsa-mcp` |
| `HALO_CLIENT_SECRET` | Same as `halopsa-mcp` |
| `CIPP_URL` | API URL from step 2, without `/api` |
| `CIPP_CLIENT_ID` | Client ID from step 2 |
| `CIPP_CLIENT_SECRET` | Application secret from step 2 |
| `CIPP_TENANT_ID` | Tenant ID from step 2 |
| `ENTRA_TENANT_ID` | Directory (tenant) ID from step 1 |
| `ENTRA_CLIENT_ID` | Application (client) ID from step 1 |
| `ENTRA_CLIENT_SECRET` | Client secret from step 1 |
| `SESSION_SECRET` | 32+ random characters. Signs the session cookie. `[Convert]::ToBase64String((1..48 | % { Get-Random -Max 256 }))` |

Secrets are per Worker: the Halo values must be entered again here even though `halopsa-mcp` already has them.

Config (`wrangler.jsonc` > `vars`; change, commit, push):

| Var | Default | Meaning |
|---|---|---|
| `DRY_RUN` | `true` | Only the exact text `false` allows real writes. |
| `APP_URL` | the workers.dev URL | Redirect URI base and the link in the email. |
| `REVIEWER_EMAILS` | empty | Comma-separated sign-in addresses allowed in. Empty = the app answers 503 to everyone. |
| `MAIL_FROM` | empty | Mailbox the email is sent from. Empty = no email. |
| `THRESHOLD_PERCENT` / `THRESHOLD_USERS` | `20` / `5` | Warning threshold; the larger of the two applies. |
| `BILLABLE_ITEM_ID` / `SEAT_ITEM_ID` | `2` / `1361` | Halo item ids of the per-user line and the Acronis M365 seats line. |
| `HALO_ONOFF_FIELD` | empty | Halo client custom field that is the on/off switch (step 3). |
| `CRON_BATCH_SIZE` | `12` | Clients refreshed per cron firing (max 15). |
| `triggers.crons` | `*/5 14 25 * *` | Run day: the third field. Fires every 5 minutes for the 14:00 UTC hour and works through the clients in batches, then sends one email. |

### 5. Deploy

Push to `main`; the repo's deploy workflow deploys this folder. The D1 database has no id in `wrangler.jsonc`,
so wrangler creates it on the first deploy. Afterwards copy the id from the deploy log (or Cloudflare > D1) into
`d1_databases[0].database_id` and push again, so the binding can never drift to a new empty database.
If the first deploy refuses a D1 binding without an id, create the database in the Cloudflare dashboard
(D1 > Create, name `user-count-review`), put its id in the config and push.

The Worker creates its own tables and the SJP row on first use (`schema.sql`).

## Adding a client

Cloudflare dashboard > D1 > `user-count-review` > Console:

```sql
-- automatic: count comes from Microsoft 365. tenant_domain = the tenant's default domain as CIPP lists it.
INSERT INTO clients (halo_client_id, name, enabled, mode, template_id, tenant_domain)
VALUES (123, 'Client Name', 1, 'automatic', -99, 'client.com');

-- manual: the reviewer types the count on the page.
INSERT INTO clients (halo_client_id, name, enabled, mode, template_id, tenant_domain)
VALUES (124, 'Other Client', 1, 'manual', -100, '');
```

Before adding, open the template in Halo and check it has exactly one "Altec Managed IT Services" line (item 2).
Then press **Refresh counts** on the page. Turn a client off with `UPDATE clients SET enabled = 0 WHERE halo_client_id = 123;`
(or, once the Halo field exists, by unticking it in Halo).

## Using the page

- **Refresh counts** re-pulls every client, one request per client, so one failure does not stop the rest.
- Rows with no change are grey and need nothing. Changed rows have **Approve** and **Skip**.
- **Approve all changed** restates the number of clients and the total monthly dollar change and asks for
  confirmation. Rows over the threshold are left out.
- **History** lists every approval, skip, dry run and failed write. Hover a row for the stored detail.
- A decision is cleared when a refresh finds different numbers than the ones it was made on.
- Adding `?test=1` to the URL shows a **Test write (same quantity)** button on unchanged rows. It sends the
  quantity the template already has, to prove the write and read-back without changing anything.

Errors shown per row: CIPP unreachable, tenant not found, CIPP cannot read the tenant (consent problem),
Halo read failed, needs setup. A write that Halo refuses, or one whose read-back finds an unexpected change,
is shown in red and logged.

## Audit log

D1 table `audit`: time, reviewer, action (`approve`, `approve_dry_run`, `skip`, `write_failed`), client, template id,
line ids, old and new quantity, HTTP status, read-back result, and a JSON detail (line quantities before and after,
problems found, totals Halo recalculated). No tokens or secrets are stored.

## Tests

```powershell
npm install
npm test          # count rule, threshold, template pattern, write body, read-back check, Halo allowlist
npm run typecheck
```

### Run it locally (no Halo, no CIPP, no Entra)

```powershell
Copy-Item .dev.vars.example .dev.vars
npm run mock      # terminal 1: fake Halo + CIPP on port 8799, from test/fixtures
npm run dev       # terminal 2: the Worker on http://localhost:8787
```

Sign-in needs Entra, so locally the session cookie is made by hand with the dev `SESSION_SECRET`
(`node test/dev-session.mjs` prints one; see the top of `test/mock-upstream.mjs` for the mock's options; `MISBEHAVE=price` makes the fake Halo change
a price so the read-back failure can be seen).

## Not verified yet

1. **A line-level POST to `/RecurringInvoice` has never been made on this tenant** (see `halopsa-mcp/README.md`,
   "Not verified yet", item 1). The first approved same-quantity write on SJP (`-62`) is that test. The read-back
   check is what catches a surprise.
2. **Which totals Halo recalculates** after a quantity change. `verifyReadBack` allows a fixed list
   (`LINE_DERIVED`, `HEADER_DERIVED` in `src/core.ts`). If the first real quantity change reports a harmless
   computed field as a problem, add it there; the write itself will already have gone through.
3. **The Halo on/off field** (step 3).
4. **The live sign-in and the email**: built to Microsoft's documented flows, not yet run against the Altec tenant.
5. **CIPP ListUsers on very large tenants**: CIPP returned the whole list for SJP (50 users). No paging is expected,
   but it has not been checked on a tenant with thousands of users.

## Security notes

- No route answers without a valid session except `/auth/login` and `/auth/callback` (they have to), and
  the cron run is not reachable over HTTP at all.
- The session is a signed cookie (8 hours). It stops working the moment the address leaves `REVIEWER_EMAILS`.
- The ID token is checked for signature (Microsoft's published keys), tenant, audience, expiry and nonce; PKCE is used.
- POST routes require the page's own origin and a JSON body.
