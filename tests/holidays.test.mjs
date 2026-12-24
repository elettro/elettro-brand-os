import test from "node:test";
import assert from "node:assert/strict";
import { handlePlannerReview } from "../services/dev-api-lambda/planner-review.mjs";
import { seedDrafts, holidayDate, holidayTimes, fixedTimes, HALLOWEEN_COPY, HOLIDAY_BRAND_SLUGS } from "../services/dev-api-lambda/holidays.mjs";

const json = (statusCode, body) => ({ statusCode, body });
const KEY = "k".repeat(40);
const event = { headers: { "x-elettro-connect-key": KEY } };
const ASSET = "22222222-2222-4222-8222-222222222222";
const brandRow = (slug = "stashbox") => ({ id: "brand-1", slug, timezone: "America/New_York", settings: {} });

function fakeClient(slug, handlers = []) {
  const seen = [];
  return { seen, async query(sql, params) {
    seen.push({ sql, params });
    if (sql.includes('FROM "Brand" WHERE "slug"')) return { rows: [brandRow(slug)] };
    for (const [match, rows] of handlers) if (sql.includes(match)) return typeof rows === "function" ? rows(params) : rows;
    return { rows: [], rowCount: 0 };
  }, async end() {} };
}
const call = (body, client, deps) => handlePlannerReview(event, body, async () => client, json, deps);

test("every brand has 3 Halloween drafts, no year, German for the two German brands", () => {
  for (const slug of HOLIDAY_BRAND_SLUGS) {
    const d = seedDrafts(slug, "halloween");
    assert.equal(d.length, 3, slug);
    for (const x of d) { assert.ok(!/\b20\d\d\b/.test(x.caption), `${slug} caption has a year`); assert.ok(x.caption.length <= 280); assert.match(x.imageName, new RegExp(`^${slug}_halloween_[123]_4x5\.jpg$`)); }
  }
  assert.match(HALLOWEEN_COPY.solarmeister[0][0], /Frohes Halloween/);
  assert.match(HALLOWEEN_COPY["neckermann-strom"][0][0], /Frohes Halloween/);
});

test("the holiday date is this year's until it passes, then next year's", () => {
  assert.equal(holidayDate("halloween", new Date("2026-10-31T18:00:00Z"), "America/New_York"), "2026-10-31");
  assert.equal(holidayDate("halloween", new Date("2026-11-01T18:00:00Z"), "America/New_York"), "2027-10-31");
});

test("holiday times: after now today, spaced per draft, never on a quarter hour", () => {
  const now = new Date("2026-10-31T18:30:00Z");
  const t = holidayTimes("2026-10-31", "America/New_York", now, 0, ["instagram", "facebook"]);
  assert.ok(t[0].getTime() >= now.getTime() + 25 * 60000);
  assert.ok(t[1] > t[0]);
  for (const d of holidayTimes("2026-10-31", "America/New_York", now, 1, ["bluesky", "mastodon", "threads"])) assert.notEqual(d.getUTCMinutes() % 15, 0);
});

test("holiday-list shows drafts with their picture; an unregistered picture is flagged", async () => {
  process.env.CONNECTIONS_API_SHARED_SECRET = KEY;
  const client = fakeClient("stashbox", [
    ['"filename" = ANY', { rows: [{ id: ASSET, filename: "stashbox_halloween_1_4x5.jpg", kind: "image", sourcePath: "/x.jpg" }] }],
    ['"destination" = ANY', { rows: [{ destination: "instagram" }, { destination: "bluesky" }] }]
  ]);
  const r = await call({ action: "holiday-list", brand: "stashbox", key: "halloween" }, client, { now: new Date("2026-10-31T18:00:00Z") });
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.date, "2026-10-31");
  assert.equal(r.body.drafts.length, 3);
  assert.equal(r.body.drafts[0].imageReady, true);
  assert.equal(r.body.drafts[1].imageReady, false);
  assert.deepEqual(r.body.destinations.sort(), ["bluesky", "instagram"]);
});

test("holiday-approve makes one approved post per network and blocks drafts without a picture", async () => {
  process.env.CONNECTIONS_API_SHARED_SECRET = KEY;
  const client = fakeClient("stashbox", [
    ['FROM "SocialAccount"', { rows: [{ id: "a1", destination: "bluesky", publishingMode: "auto" }, { id: "a2", destination: "instagram", publishingMode: "auto" }] }],
    ['"filename"=$2', (p) => ({ rows: p[1] === "stashbox_halloween_1_4x5.jpg" ? [{ id: ASSET }] : [] })],
    ['INSERT INTO "ScheduledPost"', { rows: [{ id: "00000000-0000-4000-8000-000000000001" }] }]
  ]);
  const r = await call({ action: "holiday-approve", brand: "stashbox", key: "halloween", draftIds: ["halloween-1", "halloween-2"] }, client, { now: new Date("2026-10-31T18:00:00Z") });
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.approved, 1);
  assert.equal(r.body.posts, 2);
  assert.deepEqual(r.body.waitingForImage, ["halloween-2"]);
  const ins = client.seen.filter((q) => q.sql.includes('INSERT INTO "ScheduledPost"'));
  assert.equal(ins.length, 2);
  assert.match(ins[0].sql, /'approved'/);
  assert.equal(JSON.parse(ins[0].params[5]).holiday, "halloween");
});

test("edit validates the caption; a skipped draft cannot be approved", async () => {
  process.env.CONNECTIONS_API_SHARED_SECRET = KEY;
  const c1 = fakeClient("stashbox");
  assert.equal((await call({ action: "holiday-edit", brand: "stashbox", key: "halloween", draftId: "halloween-1", caption: "" }, c1)).statusCode, 400);
  const ok = await call({ action: "holiday-edit", brand: "stashbox", key: "halloween", draftId: "halloween-1", caption: "Boo!", hashtags: ["#Halloween"] }, c1);
  assert.equal(ok.statusCode, 200);
  const saved = JSON.parse(c1.seen.find((q) => q.sql.includes('UPDATE "Brand"')).params[2]);
  assert.equal(saved.drafts[0].caption, "Boo!");
  assert.deepEqual(saved.drafts[0].hashtags, ["Halloween"]);
  const none = await call({ action: "holiday-approve", brand: "stashbox", key: "halloween", draftIds: ["nope"] }, fakeClient("stashbox"));
  assert.equal(none.statusCode, 409);
});

test("Christmas is German, 4 drafts, only for SolarMeister and Neckermann Strom, using their xmas 4x5 pictures", () => {
  for (const slug of ["solarmeister", "neckermann-strom"]) {
    const d = seedDrafts(slug, "christmas");
    assert.equal(d.length, 4, slug);
    d.forEach((x, i) => {
      assert.ok(!/\b20\d\d\b/.test(x.caption), `${slug} caption has a year`);
      assert.ok(x.caption.length <= 280);
      assert.match(x.caption, /Weihnacht|Festtage|Feiertage/);
      assert.equal(x.imageName, `${slug}_xmas_${i + 1}_4x5.jpg`);
      assert.equal(x.id, `christmas-${i + 1}`);
    });
  }
  for (const slug of ["stashbox", "elettro", "therasbox"]) assert.deepEqual(seedDrafts(slug, "christmas"), [], slug);
});

test("Christmas lands on Dec 24 and rolls to next year after it passes", () => {
  assert.equal(holidayDate("christmas", new Date("2026-12-01T15:00:00Z"), "Europe/Berlin"), "2026-12-24");
  assert.equal(holidayDate("christmas", new Date("2026-12-26T15:00:00Z"), "Europe/Berlin"), "2027-12-24");
});

test("holiday-list for Christmas asks for the brand's own xmas pictures", async () => {
  const client = fakeClient("solarmeister", [['"filename" ILIKE', { rows: [] }]]);
  const r = await call({ action: "holiday-list", brand: "solarmeister", key: "christmas" }, client, { now: new Date("2026-12-01T15:00:00Z") });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.name, "Weihnachten");
  assert.equal(r.body.drafts.length, 4);
  const q = client.seen.find((s) => s.sql.includes('"filename" ILIKE'));
  assert.equal(q.params[1], "%xmas%4x5%");
});

test("feiertage: 5 pictures and 10 videos on Dec 24-25, two New Year pictures, none of the designs Dean ruled out", () => {
  for (const slug of ["solarmeister", "neckermann-strom"]) {
    const d = seedDrafts(slug, "feiertage");
    assert.equal(d.length, 17);
    assert.equal(d.filter((x) => x.kind === "video").length, 10);
    assert.equal(d.filter((x) => /^2026-12-2[45] /.test(x.at)).length, 15);
    assert.deepEqual(d.slice(15).map((x) => [x.id, x.at]), [["feiertage-n04", "2027-01-01 00:00"], ["feiertage-n02", "2027-01-01 08:00"]]);
    for (const no of ["w01", "w03", "w06", "w08", "w09", "n03", "n10"]) assert.ok(!d.some((x) => x.id.endsWith(no)), no);
    for (const x of d) { assert.ok(!/\b20\d\d\b/.test(x.caption)); assert.ok(x.caption.length + x.hashtags.join(" #").length + 3 <= 300, x.id); assert.ok(!x.caption.includes("{")); }
  }
  assert.deepEqual(seedDrafts("stashbox", "feiertage"), []);
});

test("a fixed time is German time; one that just passed goes out soon; an old one is refused", () => {
  const now = new Date("2026-12-24T03:30:00Z");
  assert.equal(fixedTimes("2027-01-01 00:00", "Europe/Berlin", now, 0, 1)[0].toISOString(), "2026-12-31T23:00:00.000Z");
  assert.equal(fixedTimes("2026-12-24 08:00", "Europe/Berlin", now, 0, 2)[1].toISOString(), "2026-12-24T07:01:00.000Z");
  assert.equal(fixedTimes("2026-12-24 04:00", "Europe/Berlin", now, 1, 1)[0].toISOString(), "2026-12-24T04:15:00.000Z");
  assert.equal(fixedTimes("2026-12-22 08:00", "Europe/Berlin", now, 0, 1), null);
});

test("feiertage approve: a video becomes a Reel or video post, a picture stays a photo post", async () => {
  process.env.CONNECTIONS_API_SHARED_SECRET = KEY;
  const client = fakeClient("solarmeister", [
    ['FROM "SocialAccount"', { rows: [{ id: "a1", destination: "bluesky" }, { id: "a2", destination: "instagram" }] }],
    ['"filename"=$2', { rows: [{ id: ASSET }] }],
    ['INSERT INTO "ScheduledPost"', { rows: [{ id: "00000000-0000-4000-8000-000000000001" }] }]
  ]);
  const r = await call({ action: "holiday-approve", brand: "solarmeister", key: "feiertage", draftIds: ["feiertage-w02", "feiertage-v01"] }, client, { now: new Date("2026-12-24T03:30:00Z") });
  assert.equal(r.body.posts, 4, JSON.stringify(r.body));
  const ins = client.seen.filter((q) => q.sql.includes('INSERT INTO "ScheduledPost"'));
  assert.deepEqual(ins.map((q) => q.params[9]), ["post", "post", "video", "reel"]);
});
