import test from "node:test";
import assert from "node:assert/strict";
import { handlePlannerReview } from "../services/dev-api-lambda/planner-review.mjs";
import { SPOTLIGHTS, seedSpotlightDrafts, spotlightTimes, spotlightDefaultDate, captionLimit } from "../services/dev-api-lambda/spotlights.mjs";

const json = (statusCode, body) => ({ statusCode, body });
const KEY = "k".repeat(40);
const event = { headers: { "x-elettro-connect-key": KEY } };
const VIDEO = "33333333-3333-4333-8333-333333333333";
const KEYNAME = "multicam-explainer";
const brandRow = (slug = "elettro") => ({ id: "brand-1", slug, timezone: "America/New_York", settings: {} });

function fakeClient(slug, handlers = []) {
  const seen = [];
  return { seen, async query(sql, params) {
    seen.push({ sql, params });
    if (sql.includes('FROM "Brand" WHERE "slug"')) return { rows: [brandRow(slug)] };
    for (const [match, rows] of handlers) if (sql.includes(match)) return typeof rows === "function" ? rows(params) : rows;
    return { rows: [], rowCount: 0 };
  }, async end() {} };
}
const call = (body, client, deps) => {
  process.env.CONNECTIONS_API_SHARED_SECRET = KEY;
  return handlePlannerReview(event, body, async () => client, json, deps);
};

test("drafts: no URL in any caption, never a link post on X or Instagram, captions fit", () => {
  for (const slug of SPOTLIGHTS[KEYNAME].brands) {
    const drafts = seedSpotlightDrafts(KEYNAME, slug);
    assert.ok(drafts.length >= 15, slug);
    for (const d of drafts) {
      assert.ok(!/https?:\/\/|www\./i.test(d.caption), `${slug} ${d.id} has a URL`);
      assert.ok(!/\b20\d\d\b/.test(d.caption), `${slug} ${d.id} has a year`);
      assert.ok(d.caption.length <= captionLimit(d.destination), `${slug} ${d.id} too long (${d.caption.length})`);
      if (d.placement === "songlink") assert.ok(!["x", "instagram"].includes(d.destination), `${slug} ${d.id} link post on ${d.destination}`);
    }
    assert.ok(!drafts.some((d) => d.destination === "tiktok"), "TikTok waits for its app review");
  }
  assert.deepEqual(seedSpotlightDrafts(KEYNAME, "stashbox"), []);
});

test("times: from 10:00 local, 13 minutes apart, never on a quarter hour; today starts after now", () => {
  const now = new Date("2026-12-04T20:00:00Z");
  const t = spotlightTimes("2026-12-05", "America/New_York", now, 3);
  assert.equal(t[0].toISOString(), "2026-12-05T15:04:00.000Z");
  assert.equal(t[1].toISOString(), "2026-12-05T15:13:00.000Z");
  for (const d of t) assert.notEqual(d.getUTCMinutes() % 15, 0);
  const today = spotlightTimes("2026-12-04", "America/New_York", now, 1);
  assert.ok(today[0].getTime() >= now.getTime() + 25 * 60000);
  assert.equal(spotlightDefaultDate(now, "America/New_York"), "2026-12-05");
});

test("list shows drafts for connected networks and the video from the Elettro library", async () => {
  const client = fakeClient("deanpalermo", [
    ['FROM "Asset" a JOIN "Brand" b', { rows: [{ id: VIDEO, filename: "elettro_multicam_explainer_9x16.mp4", kind: "video", sourcePath: "/x.mp4", title: null, durationMs: 68000 }] }],
    ['FROM "SocialAccount"', { rows: [{ id: "acc-ig", destination: "instagram" }, { id: "acc-fb", destination: "facebook" }] }]
  ]);
  const r = await call({ brand: "deanpalermo", action: "spotlight-list", key: KEYNAME }, client, { now: new Date("2026-12-04T20:00:00Z") });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.video.id, VIDEO);
  assert.equal(r.body.date, "2026-12-05");
  const ig = r.body.drafts.find((d) => d.id === "video-instagram");
  assert.equal(ig.connected, true);
  assert.equal(r.body.drafts.find((d) => d.id === "video-x").connected, false);
  assert.equal(r.body.drafts.find((d) => d.id === "link-facebook").postDate, "2026-12-07");
});

test("approve: one post per connected draft; link posts carry the card, the video is the asset", async () => {
  const inserts = [];
  const client = fakeClient("elettro", [
    ['FROM "Asset" a JOIN "Brand" b', { rows: [{ id: VIDEO, filename: "elettro_multicam_explainer_9x16.mp4", kind: "video" }] }],
    ['FROM "SocialAccount"', { rows: [{ id: "acc-fb", destination: "facebook", publishingMode: "auto" }, { id: "acc-x", destination: "x", publishingMode: "auto" }] }],
    ['INSERT INTO "ScheduledPost"', (params) => { inserts.push(params); return { rows: [{ id: `44444444-4444-4444-8444-44444444444${inserts.length}` }] }; }]
  ]);
  const r = await call({ brand: "elettro", action: "spotlight-approve", key: KEYNAME, draftIds: ["video-facebook", "link-facebook", "video-x", "video-instagram"] }, client, { now: new Date("2026-12-04T20:00:00Z") });
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.approved, 3); // Instagram is not connected
  const link = inserts.find((p) => p[3] === "songlink");
  const card = JSON.parse(link[6]);
  assert.equal(card.songLink.url, SPOTLIGHTS[KEYNAME].link.url);
  assert.equal(card.copy.primaryLink, SPOTLIGHTS[KEYNAME].link.url);
  assert.equal(link[2], VIDEO);
  const x = inserts.find((p) => p[1] === "acc-x");
  assert.equal(JSON.parse(x[6]).copy.primaryLink, null);
  assert.ok(!/https?:\/\//.test(x[9]));
  const saved = client.seen.find((q) => q.sql.includes("'{spotlights}'"));
  assert.ok(saved, "state saved");
});

test("approve without the video asks for it", async () => {
  const client = fakeClient("elettro", [['FROM "SocialAccount"', { rows: [{ id: "acc-fb", destination: "facebook" }] }]]);
  const r = await call({ brand: "elettro", action: "spotlight-approve", key: KEYNAME, draftIds: ["video-facebook"] }, client, { now: new Date("2026-12-04T20:00:00Z") });
  assert.equal(r.statusCode, 409);
  assert.match(r.body.error, /library/);
});

test("edit refuses a URL in the caption and an over-long X caption", async () => {
  const client = fakeClient("elettro");
  const url = await call({ brand: "elettro", action: "spotlight-edit", key: KEYNAME, draftId: "video-x", caption: "see https://elettro.com" }, client);
  assert.equal(url.statusCode, 400);
  const long = await call({ brand: "elettro", action: "spotlight-edit", key: KEYNAME, draftId: "video-x", caption: "a".repeat(300) }, client);
  assert.equal(long.statusCode, 400);
  const ok = await call({ brand: "elettro", action: "spotlight-edit", key: KEYNAME, draftId: "video-x", caption: "Three devices.", hashtags: ["#MultiCam"] }, client);
  assert.equal(ok.statusCode, 200);
});

test("date: today or later only", async () => {
  const client = fakeClient("elettro");
  const now = new Date("2026-12-04T20:00:00Z");
  assert.equal((await call({ brand: "elettro", action: "spotlight-date", key: KEYNAME, date: "2026-12-03" }, client, { now })).statusCode, 400);
  assert.equal((await call({ brand: "elettro", action: "spotlight-date", key: KEYNAME, date: "2026-12-08" }, client, { now })).statusCode, 200);
});
