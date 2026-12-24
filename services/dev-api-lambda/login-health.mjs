// Daily login check (Dean 2026-12-24: every day at 7 AM New York time, warn like the "login expires" banner).
//
// How it runs: once a day per account, claim-due-posts hands the network's own worker the account ids to check
// (`loginChecks`). The worker tests each login inside its normal tick and answers with record-login-checks. Doing it in
// the tick matters: Bluesky, X, TikTok and Pinterest rotate their refresh token on use, and a second process refreshing
// the same login at the same moment can get it revoked.
//
// What counts as "stopped working" on the public status feed (loginProblem):
//   kind "login"  the network rejected the saved login at the last check, or the newest failed post says so
//   kind "posts"  the last FAILURES_IN_A_ROW or more posts of one format all failed, for whatever reason
// A reconnect touches SocialAccount.updatedAt, which clears the warning at once and asks for a fresh check.
import { localDateTimeToUtc, ymdInTimeZone, addDaysToYmd } from "./planner-v2.mjs";

export const CHECK_TIME = "07:00";
export const CHECK_ZONE = "America/New_York";
export const FAILURES_IN_A_ROW = 2;
const FAILURE_WINDOW_DAYS = 14;

/** The most recent 7 AM New York: an account checked before this moment is due. */
export function lastCheckTime(now = new Date()) {
  const today = ymdInTimeZone(now, CHECK_ZONE);
  const at = localDateTimeToUtc(today, CHECK_TIME, CHECK_ZONE);
  return at <= now ? at : localDateTimeToUtc(addDaysToYmd(today, -1), CHECK_TIME, CHECK_ZONE);
}

// The network (or our connection to it) had a bad moment: says nothing about the login.
const TRANSIENT = /timed? ?out|aborted|fetch failed|\bECONN|\bENOTFOUND|socket|HTTP 5\d\d|failed:? 5\d\d|\b429\b|rate.?limit|too many|temporar|try again|please retry|unavailable|limit reached/i;
const LOGIN = new RegExp([
  "reconnect (it|the profile) on /connections",
  "\\bno [\\w-]+ (login|account|profile|publication|token|page)\\b.{0,30}\\b(connected|stored)\\b",
  "(login|token|session|cookie)\\b.{0,80}\\b(expired|revoked|rejected|disabled|invalid|invalidated)\\b",
  "(rejected|invalid|expired|revoked|validating) (the )?(login|access token|refresh token|token|session)",
  "refresh failed", "would not renew", "no refresh token", "invalid_grant", "invalid.?token",
  "\\bunauthori[sz]ed\\b", "HTTP 401", "please sign in", "can't find the specified secret"
].join("|"), "i");

/** "login" (the saved login is refused), "transient" (try again later) or "other". */
export function errorKind(message) {
  const text = String(message || "");
  // Workers also sign in to Dropbox to fetch the file; that is never the social account's login.
  if (/dropbox/i.test(text)) return "other";
  if (TRANSIENT.test(text)) return "transient";
  return LOGIN.test(text) ? "login" : "other";
}

// Looked up first because ALTER locks the table even when the columns exist. Once per Lambda container.
let columnsReady = false;
export async function ensureLoginCheckColumns(client) {
  if (columnsReady) return;
  const found = (await client.query(
    `SELECT COUNT(*)::int AS n FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'SocialAccount' AND column_name IN ('loginCheckedAt','loginFailedAt')`)).rows[0]?.n;
  if (found !== 2) {
    await client.query(`ALTER TABLE "SocialAccount" ADD COLUMN IF NOT EXISTS "loginCheckedAt" TIMESTAMP(3), ADD COLUMN IF NOT EXISTS "loginFailedAt" TIMESTAMP(3)`);
  }
  columnsReady = true;
}

/** Account ids on this network not checked since the last 7 AM, or changed (reconnected) since their check. */
export async function dueLoginChecks(client, destination, now = new Date()) {
  await ensureLoginCheckColumns(client);
  return (await client.query(
    `SELECT DISTINCT "externalAccountId" AS "id" FROM "SocialAccount"
     WHERE "destination" = $1 AND "status" = 'active' AND "externalAccountId" IS NOT NULL
       AND ("loginCheckedAt" IS NULL OR "loginCheckedAt" < $2 OR "loginCheckedAt" < "updatedAt")`,
    [destination, lastCheckTime(now)])).rows.map((r) => r.id);
}

// IAM-only, from a worker: { destination, results: [{ id, ok, error? }] }. A network hiccup is left unrecorded, so the
// next tick asks again; an error that isn't clearly about the login is logged and counts as checked (no false alarm).
export async function recordLoginChecks(event, connectDatabase, json) {
  const destination = String(event.destination || "");
  const results = Array.isArray(event.results) ? event.results.filter((r) => r?.id) : [];
  if (!destination || !results.length) return json(400, { ok: false, error: "destination and results are required" });
  const summary = { working: 0, failed: 0, retry: 0, unclear: 0 };
  const client = await connectDatabase();
  try {
    await ensureLoginCheckColumns(client);
    for (const r of results) {
      const kind = r.ok === true ? "ok" : errorKind(r.error);
      if (kind !== "ok") console.error("[login-check]", destination, r.id, kind, String(r.error || "").slice(0, 300));
      if (kind === "transient") { summary.retry++; continue; }
      await client.query(
        `UPDATE "SocialAccount" SET "loginCheckedAt" = CURRENT_TIMESTAMP,
                "loginFailedAt" = CASE $3::text WHEN 'login' THEN COALESCE("loginFailedAt", CURRENT_TIMESTAMP) WHEN 'ok' THEN NULL ELSE "loginFailedAt" END
         WHERE "destination" = $1 AND "externalAccountId" = $2`, [destination, String(r.id), kind]);
      summary[{ login: "failed", ok: "working", other: "unclear" }[kind]]++;
    }
    return json(200, { ok: true, destination, ...summary });
  } finally {
    try { await client.end(); } catch {}
  }
}

/** Per account and format: posts that failed since the last one that went out, and since the last reconnect. */
export async function loadPostFailures(client, brandId) {
  return (await client.query(
    `SELECT sp."socialAccountId" AS "accountId", sp."placement"::text AS "placement", COUNT(*)::int AS "count",
            MIN(sp."scheduledFor") AS "since", MAX(sp."updatedAt") AS "lastFailedAt",
            (ARRAY_AGG(sp."scoreBreakdown"->'publish'->>'error' ORDER BY sp."scheduledFor" DESC))[1] AS "error"
     FROM "ScheduledPost" sp JOIN "SocialAccount" sa ON sa."id" = sp."socialAccountId"
     WHERE sp."brandId" = $1 AND sp."status" = 'failed' AND sa."externalAccountId" IS NOT NULL
       AND sp."scheduledFor" > CURRENT_TIMESTAMP - make_interval(days => $2) AND sp."updatedAt" > sa."updatedAt"
       AND NOT EXISTS (SELECT 1 FROM "ScheduledPost" ok WHERE ok."socialAccountId" = sp."socialAccountId"
         AND ok."placement" = sp."placement" AND ok."status" = 'published' AND ok."scheduledFor" > sp."scheduledFor")
     GROUP BY 1, 2`, [brandId, FAILURE_WINDOW_DAYS])).rows;
}

const iso = (value) => (value ? new Date(value).toISOString() : null);

/** What the banner shows for one account, or null. The feed is public, so error texts and ids stay out of it. */
export function loginProblem(account, failures = []) {
  if (!account?.externalAccountId) return null;
  // A check from before the last reconnect says nothing about the login stored now.
  const checkCurrent = account.loginCheckedAt && new Date(account.loginCheckedAt) >= new Date(account.updatedAt || 0);
  if (checkCurrent && account.loginFailedAt) return { kind: "login", since: iso(account.loginFailedAt) };
  const mine = failures.filter((f) => f.accountId === account.id).sort((a, b) => b.count - a.count);
  // A refusal from before the last check is old news: that check tested the login itself.
  const refused = mine.find((f) => errorKind(f.error) === "login" && (!checkCurrent || new Date(f.lastFailedAt) > new Date(account.loginCheckedAt)));
  if (refused) return { kind: "login", since: iso(refused.since) };
  const failing = mine.find((f) => f.count >= FAILURES_IN_A_ROW);
  return failing ? { kind: "posts", since: iso(failing.since), count: failing.count, placement: failing.placement } : null;
}
