// Prints a session cookie for LOCAL runs only (signed with the SESSION_SECRET in .dev.vars).
//   node test/dev-session.mjs     then send it as the Cookie header, or paste it in the browser's dev tools.
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8").split(/\r?\n/).filter((l) => l.includes("=") && !l.startsWith("#")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const body = Buffer.from(JSON.stringify({ email: vars.REVIEWER_EMAILS.split(",")[0].trim().toLowerCase(), exp: Date.now() + 8 * 3600e3 })).toString("base64url");
console.log(`__Host-ucr_session=${body}.${crypto.createHmac("sha256", vars.SESSION_SECRET).update(`session.${body}`).digest("base64url")}`);
