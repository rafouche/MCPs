export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  // config (wrangler.jsonc vars)
  DRY_RUN?: string;
  APP_URL: string;
  REVIEWER_EMAILS?: string;
  MAIL_FROM?: string;
  THRESHOLD_PERCENT?: string;
  THRESHOLD_USERS?: string;
  BILLABLE_ITEM_ID?: string;
  SEAT_ITEM_ID?: string;
  HALO_ONOFF_FIELD?: string;
  CRON_BATCH_SIZE?: string;
  CIPP_TOKEN_URL?: string; // optional: the "Token URL" from CIPP's CIPP-API page. Default is built from CIPP_TENANT_ID.
  // secrets (wrangler secret put)
  HALO_BASE_URL: string;
  HALO_CLIENT_ID: string;
  HALO_CLIENT_SECRET: string;
  CIPP_URL: string;
  CIPP_CLIENT_ID: string;
  CIPP_CLIENT_SECRET: string;
  CIPP_TENANT_ID: string;
  ENTRA_TENANT_ID: string;
  ENTRA_CLIENT_ID: string;
  ENTRA_CLIENT_SECRET: string;
  SESSION_SECRET: string;
}
export const num = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
export const isDryRun = (env: Env) => (env.DRY_RUN ?? "true").trim().toLowerCase() !== "false";
export const reviewers = (env: Env) => (env.REVIEWER_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
