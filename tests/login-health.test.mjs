import test from "node:test";
import assert from "node:assert/strict";
import { lastCheckTime, errorKind, loginProblem, recordLoginChecks } from "../services/dev-api-lambda/login-health.mjs";
import { checkLogins, publishingTick } from "../services/bluesky-lambda/index.mjs";
import { publishingTick as metaTick } from "../services/meta-lambda/index.mjs";
import { bannerNotices, newestFailure, withoutJustConnected } from "../apps/web/lib/token-expiry.ts";

const json = (statusCode, body) => ({ statusCode, body });

test("the check is due at 7 AM New York, winter and summer", () => {
  assert.equal(lastCheckTime(new Date("2026-12-24T12:05:00Z")).toISOString(), "2026-12-24T12:00:00.000Z");
  assert.equal(lastCheckTime(new Date("2026-12-24T11:59:00Z")).toISOString(), "2026-12-23T12:00:00.000Z");
  assert.equal(lastCheckTime(new Date("2026-07-01T11:05:00Z")).toISOString(), "2026-07-01T11:00:00.000Z");
});

test("the workers' own login errors are recognised", () => {
  for (const m of [
    "No Bluesky account is connected for did:plc:abc", "The Bluesky login for @a was rejected (session was deleted); reconnect it on /connections",
    "No facebook login is connected for 123; connect it on /connections", "No Threads account is connected for 1", "No TikTok account is connected for x",
    "No Snapchat profile is connected for x", "No Substack login is stored for elettro; reconnect it on /connections", "No Pinterest token stored for 1",
    "No LinkedIn token stored for urn:li:person:x", "The LinkedIn login has expired; reconnect it on /connections",
    "LinkedIn would not renew the page login: invalid", "TikTok refresh failed: refresh_token is invalid", "Google token refresh failed (HTTP 400 invalid_grant)",
    "Meta login check failed: Error validating access token: The session has been invalidated", "Mastodon login check failed: Your login is currently disabled",
    "Threads me failed: Error validating access token: Session has expired", "Substack rejected the login for a.substack.com (the session cookie probably expired); reconnect it on /connections"
  ]) assert.equal(errorKind(m), "login", m);
});

test("network trouble and content problems are not login problems", () => {
  for (const m of ["fetch failed", "The operation was aborted due to timeout", "Google token refresh failed (HTTP 503 )", "Threads refresh failed: 502", "Meta login check failed: Application request limit reached"]) assert.equal(errorKind(m), "transient", m);
  for (const m of ["Dropbox refresh failed (HTTP 400)", "Bluesky video upload failed: HTTP 400 unconfirmed_email", "every slide must be a .jpg, .png or .webp image", "Upload never reported back; check the channel before retrying"]) assert.equal(errorKind(m), "other", m);
});

const account = { id: "a1", externalAccountId: "did", updatedAt: "2026-12-20T00:00:00Z", loginCheckedAt: "2026-12-24T12:01:00Z", loginFailedAt: null };
const refusal = { accountId: "a1", placement: "post", count: 1, since: "2026-12-24T08:00:00Z", lastFailedAt: "2026-12-24T08:01:00Z", error: "No Bluesky account is connected for did" };

test("a failed check warns until the account is reconnected", () => {
  const failed = { ...account, loginFailedAt: "2026-12-23T12:01:00Z" };
  assert.deepEqual(loginProblem(failed), { kind: "login", since: "2026-12-23T12:01:00.000Z" });
  assert.equal(loginProblem({ ...failed, updatedAt: "2026-12-24T15:00:00Z" }), null);
  assert.equal(loginProblem({ ...failed, externalAccountId: null }), null);
  assert.equal(loginProblem(account), null);
});

test("a refused post warns without waiting for the check; a later good check overrules it", () => {
  assert.equal(loginProblem({ ...account, loginCheckedAt: null }, [refusal]).kind, "login");
  assert.equal(loginProblem(account, [refusal]), null);
  assert.equal(loginProblem(account, [{ ...refusal, lastFailedAt: "2026-12-24T14:00:00Z" }]).kind, "login");
  assert.equal(loginProblem({ ...account, id: "other" }, [refusal]), null);
});

test("two failures in a row of one format warn, one does not, and the error text stays private", () => {
  const video = { ...refusal, placement: "video", error: "unconfirmed_email" };
  assert.equal(loginProblem(account, [video]), null);
  assert.deepEqual(loginProblem(account, [{ ...video, count: 3 }]), { kind: "posts", since: "2026-12-24T08:00:00.000Z", count: 3, placement: "video" });
});

test("record: a network hiccup is not saved, so the next tick asks again", async () => {
  const saved = [];
  const db = async () => ({ end: async () => {}, query: async (sql, args) => { if (sql.startsWith("UPDATE")) saved.push(args); return { rows: [{ n: 2 }] }; } });
  const r = await recordLoginChecks({ destination: "x", results: [{ id: "1", ok: true }, { id: "2", ok: false, error: "fetch failed" }, { id: "3", ok: false, error: "invalid_grant" }, { id: "4", ok: false, error: "odd" }] }, db, json);
  assert.deepEqual(saved, [["x", "1", "ok"], ["x", "3", "login"], ["x", "4", "other"]]);
  assert.deepEqual(r.body, { ok: true, destination: "x", working: 1, failed: 1, retry: 1, unclear: 1 });
});

test("worker: tests only the listed logins, one failure doesn't stop the rest, saving can't break the tick", async () => {
  const calls = [];
  await checkLogins("bluesky", undefined, async () => {}, async (p) => { calls.push(p); });
  assert.equal(calls.length, 0);
  await checkLogins("bluesky", ["a", "b"], async (id) => { if (id === "a") throw new Error("dead"); }, async (p) => { calls.push(p); });
  assert.deepEqual(calls[0], { action: "record-login-checks", destination: "bluesky", results: [{ id: "a", ok: false, error: "dead" }, { id: "b", ok: true }] });
  await checkLogins("bluesky", ["a"], async () => {}, async () => { throw new Error("api down"); });
});

test("Bluesky tick: a missing login is reported dead, a working one is read from the account's server", async () => {
  const calls = [], reads = [];
  await publishingTick({
    callApi: async (p) => { calls.push(p); return p.action === "claim-due-posts" ? { ok: true, posts: [], loginChecks: ["did:dead", "did:live"] } : { ok: true }; },
    find: async (_brand, did) => { if (did === "did:dead") throw new Error(`No Bluesky account is connected for ${did}`); return { did }; },
    getClient: async () => ({ changed: new Set(), client: { restore: async () => ({ fetchHandler: async (path) => { reads.push(path); return new Response("{}"); } }) } }),
    countdowns: async () => {}
  });
  assert.deepEqual(reads, ["/xrpc/com.atproto.server.getSession"]);
  assert.deepEqual(calls.at(-1).results.map((r) => r.ok), [false, true]);
});

test("Meta tick reports each network's logins separately", async () => {
  const calls = [];
  await metaTick({ callApi: async (p) => { calls.push(p); return p.action === "claim-due-posts" ? { ok: true, posts: [] } : { ok: true }; } });
  assert.equal(calls.filter((c) => c.action === "record-login-checks").length, 0);
});

test("banner wording: stopped, failing and expiring, one line per account", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  const profile = (destination, loginProblem, tokenExpiresAt = null) => ({ destination, loginProblem, tokenExpiresAt });
  const out = bannerNotices({ brands: [{ slug: "solarmeister", name: "SolarMeister", profiles: [
    profile("bluesky", { kind: "login", since: null }, "2027-05-01T00:00:00Z"), profile("instagram", { kind: "posts", since: "2026-12-20T00:00:00Z", count: 3, placement: "video" }),
    profile("linkedin", null, "2026-12-28T12:00:00Z"), profile("x", null), profile("youtube")] }] }, now);
  assert.deepEqual(out.map((n) => [n.network, n.text, n.href || n.failing]), [
    ["Bluesky", "login stopped working; posts are not going out.", "/connections?brand=solarmeister#bluesky"],
    ["Instagram", "the last 3 video posts failed.", { destination: "instagram", placement: "video", since: "2026-12-20T00:00:00Z" }],
    ["LinkedIn", "login expires in 4 days.", "/connections?brand=solarmeister#linkedin"]]);
});

test("Instagram and Facebook reconnect on their shared Meta card", () => {
  const profiles = ["instagram", "facebook"].map((destination) => ({ destination, loginProblem: { kind: "login", since: null } }));
  assert.deepEqual(bannerNotices({ brands: [{ slug: "elettro", name: "Elettro", profiles }] }).map((n) => n.href), ["/connections?brand=elettro#meta", "/connections?brand=elettro#meta"]);
});

test("See why finds the newest failed post of that network and format", () => {
  const post = (scheduledFor, over = {}) => ({ destination: "pinterest", placement: "carousel", status: "failed", scheduledFor, failureReason: scheduledFor, ...over });
  const f = { destination: "pinterest", placement: "carousel", since: null };
  assert.equal(newestFailure([post("2026-12-11"), post("2026-12-20"), post("2026-12-22", { placement: "pin" }), post("2026-12-23", { status: "approved" })], f).failureReason, "2026-12-20");
  assert.equal(newestFailure([], f), null);
});

test("a login reconnected a moment ago is not called dead by an older feed", () => {
  const dead = (destination) => ({ destination, loginProblem: { kind: "login", since: null } });
  const feed = (generatedAt) => ({ generatedAt, brands: [{ slug: "pianomusicsoothing", name: "Piano", profiles: [dead("facebook"), dead("instagram"), dead("tiktok")] }] });
  const just = { brand: "pianomusicsoothing", network: "meta", at: Date.parse("2026-12-24T15:32:00Z") };
  const shown = (f, j) => withoutJustConnected(bannerNotices(f), f, j).map((n) => n.network);
  assert.deepEqual(shown(feed("2026-12-24T15:31:30Z"), just), ["TikTok"]);
  assert.deepEqual(shown(feed("2026-12-24T15:32:30Z"), just), ["Facebook", "Instagram", "TikTok"]);
  assert.deepEqual(shown(feed("2026-12-24T15:31:30Z"), { ...just, brand: "elettro" }), ["Facebook", "Instagram", "TikTok"]);
  assert.deepEqual(shown(feed("2026-12-24T15:31:30Z"), null), ["Facebook", "Instagram", "TikTok"]);
});
