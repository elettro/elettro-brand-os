// Song link posts (Dean 2026-12-02): a link to one song's page on stashbox.com/radio, sent in each network's link field so it
// shows as a card with the song artwork; the caption is a write-up with no URL. Stashbox, The Ras Box and Elettro only.
import test from "node:test";
import assert from "node:assert/strict";
import { PUBLISHING_FORMATS, SONG_LINK_BRANDS, formatsForBrand, formatOf, isPlannable } from "../services/dev-api-lambda/publishing-formats.mjs";
import { songShareUrl, buildSongFacts } from "../services/dev-api-lambda/song-facts.mjs";
import { planWeek, resolvePlannerSettings, sectorsForAccount, SONG_LINK_SECTOR } from "../services/dev-api-lambda/planner-v2.mjs";
import { songLinkCopy, writeWeekCopy } from "../services/dev-api-lambda/copywriter.mjs";
import { planPostLink } from "../services/dev-api-lambda/link-tracking.mjs";
import * as threads from "../services/threads-lambda/index.mjs";
import * as meta from "../services/meta-lambda/index.mjs";
import * as linkedin from "../services/linkedin-lambda/index.mjs";
import * as bluesky from "../services/bluesky-lambda/index.mjs";
import * as mastodon from "../services/mastodon-lambda/index.mjs";
import * as pinterest from "../services/pinterest-lambda/index.mjs";

const SHARE = "https://stashbox.com/radio/song/apples-and-bananas-the-ras-box/";
const ART = "https://d1ufj7xan6uxy0.cloudfront.net/songs/the-ras-box/tracks/apples/artwork/16x9.png";
const CARD = { url: SHARE, songKey: "apples-and-bananas-the-ras-box", title: "Apples and Bananas by The Ras Box",
  description: "Listen to Apples and Bananas by The Ras Box on Stashbox Radio.", imageUrl: ART };
const claimed = (placement, extra = {}) => ({ id: "p1", placement, caption: "Apples and Bananas, by The Ras Box.\nPress play on Stashbox Radio.",
  hashtags: ["#therasbox", "#reggae"], primaryLink: SHARE, songLink: CARD, brand: "therasbox", ...extra });

test("song link formats: one per network, only for Stashbox, The Ras Box and Elettro, Instagram and X never planned", () => {
  const rows = PUBLISHING_FORMATS.filter((f) => f.placement === "songlink");
  assert.deepEqual(SONG_LINK_BRANDS, ["stashbox", "therasbox", "elettro"]);
  assert.deepEqual(rows.map((f) => f.destination).sort(), ["bluesky", "facebook", "instagram", "linkedin", "mastodon", "pinterest", "threads", "x"]);
  for (const slug of SONG_LINK_BRANDS) assert.equal(formatsForBrand(slug).filter((f) => f.placement === "songlink").length, 8);
  assert.equal(formatsForBrand("solarmeister").some((f) => f.placement === "songlink"), false);
  assert.equal(isPlannable(formatOf("instagram", "songlink")), false);
  assert.equal(isPlannable(formatOf("x", "songlink")), false);
  for (const f of rows.filter(isPlannable)) assert.ok(f.bestPerDay?.text && f.bestPerDay?.why, `${f.destination} shows a best-practice number`);
});

test("the share page URL is <radio>/song/<song_key>/ and never the ?song= player link", () => {
  assert.equal(songShareUrl("apples-and-bananas-the-ras-box"), SHARE);
  assert.equal(songShareUrl("a-b", { radioBaseUrl: "https://stashbox.com/radio" }), "https://stashbox.com/radio/song/a-b/");
  assert.equal(songShareUrl("a-b", { shareBaseUrl: "https://stashbox.com/radio/dev/song" }), "https://stashbox.com/radio/dev/song/a-b/");
  assert.equal(songShareUrl("../etc"), null);
  const facts = buildSongFacts(["apples-and-bananas"], [{ song_key: "apples-and-bananas-the-ras-box", song_name: "Apples and Bananas", artist: "The Ras Box", resolved_artwork_url: ART }]);
  assert.equal(facts["apples-and-bananas"].shareUrl, SHARE);
});

test("planner: a song link account plans only song-tagged assets whose song has a share page and artwork", () => {
  const settings = resolvePlannerSettings({ planner: {
    pool: { kinds: ["image", "video"], aspectRatios: [] },
    sectors: [{ slug: "song-promos", priority: 1, share: 1, match: { tagsAny: ["song-promo"] } }],
    cooldowns: { assetDays: 7, songDays: 3, productDays: 3 }, exploration: { default: 0 }
  } });
  const asset = (id, tags) => ({ id, filename: `${id}.mp4`, kind: "video", aspectRatioLabel: "9x16", tags, priority: "normal",
    eligibilityType: "evergreen", allowedDestinations: [], excludedDestinations: [], createdAt: "2026-11-01T00:00:00Z" });
  const assets = [asset("a1", ["song:apples-and-bananas"]), asset("a2", ["song-promo"]), asset("a3", ["song:no-page"])];
  const songFacts = { "apples-and-bananas": { shareUrl: SHARE, artworkUrl: ART }, "no-page": { shareUrl: null } };
  const account = { socialAccountId: "fb", destination: "facebook", placement: "songlink", postsPerWeek: 7, timezone: "America/New_York" };
  assert.deepEqual(sectorsForAccount(account, settings), [SONG_LINK_SECTOR]);
  const plan = planWeek({ assets, accounts: [account], settings, weekStart: "2026-12-07", timeZone: "America/New_York",
    now: new Date("2026-12-02T12:00:00Z"), songFacts });
  const planned = plan.slots.filter((s) => s.status === "planned");
  assert.ok(planned.length >= 1);
  for (const s of planned) { assert.equal(s.assetId, "a1"); assert.equal(s.sector, "song-link"); }
  // The 3-day song cooldown leaves gaps rather than repeating the song every day.
  assert.ok(plan.slots.some((s) => s.status === "gap"));
});

test("copy: a placeholder write-up with no URL, the link and artwork travel as the card", async () => {
  const slot = { slotId: "s1", destination: "threads", placement: "songlink", sector: "song-link", assetId: "a1" };
  const facts = { "apples-and-bananas": { title: "Apples and Bananas", artist: "The Ras Box", shareUrl: SHARE, artworkUrl: ART, songKey: CARD.songKey } };
  const copy = songLinkCopy({ tags: ["song:apples-and-bananas"] }, slot, facts, "therasbox");
  assert.equal(copy.status, "ready");
  assert.doesNotMatch(copy.caption, /https?:\/\//);
  assert.equal(copy.primaryLink, SHARE);
  assert.deepEqual(copy.songLink, CARD);
  assert.deepEqual(copy.problems, []);
  assert.equal(songLinkCopy({ tags: ["song:x"] }, slot, {}, "stashbox").status, "blocked");
  const [written] = await writeWeekCopy({ slots: [slot], assetsById: new Map([["a1", { id: "a1", tags: ["song:apples-and-bananas"] }]]), songFacts: facts, links: {}, brandSlug: "therasbox" });
  assert.equal(written.copy.songLink.url, SHARE);
});

test("tracking keeps the real song page as the card link (with ?eo= and utm), never a short link", () => {
  const out = planPostLink({ destination: "threads", placement: "songlink", caption: "No URL here.", primaryLink: SHARE },
    { host: "go.stashbox.com", origins: ["https://stashbox.com"] }, "abc2345");
  assert.match(out.primaryLink, /^https:\/\/stashbox\.com\/radio\/song\/apples-and-bananas-the-ras-box\/\?eo=abc2345&utm_source=threads/);
  assert.equal(out.caption, undefined);
});

test("Threads: a text post with link_attachment", async () => {
  const request = threads.requestFromPost({ ...claimed("songlink"), channelId: "123" });
  assert.equal(request.mediaType, "TEXT");
  assert.equal(request.linkAttachment, SHARE);
  const sent = [];
  await threads.publish({ userId: "123" }, request, { call: async (path, opts) => { sent.push(opts?.params); return path.endsWith("threads") || path.endsWith("threads_publish") ? { id: "9" } : { status: "FINISHED" }; } });
  assert.equal(sent[0].link_attachment, SHARE);
  assert.doesNotMatch(sent[0].text, /https?:\/\//);
  assert.throws(() => threads.requestFromPost({ ...claimed("songlink"), caption: `Listen ${SHARE}` }), /must not contain a URL/);
});

test("Facebook: a Page feed post with the link; Instagram refuses", async () => {
  const request = meta.publishRequest("facebook", { ...claimed("songlink"), channelId: "page" });
  const calls = [];
  await meta.publishFacebook({ pageId: "page" }, request, { call: async (...a) => { calls.push(a); return { id: "1_2" }; } });
  assert.deepEqual(calls[0].slice(0, 2), ["POST", "page/feed"]);
  assert.equal(calls[0][2].link, SHARE);
  assert.throws(() => meta.publishRequest("instagram", claimed("songlink")), /Instagram has no link posts/);
});

test("LinkedIn: an article post whose thumbnail is the song artwork", async () => {
  const post = { ...claimed("songlink"), channelId: "urn:li:organization:1" };
  let body, fetched;
  await linkedin.publish({ accessToken: "t" }, post, {
    call: async (_m, _p, b) => { body = b; return { headers: { get: () => "urn:li:share:9" } }; },
    upload: { image: async (_r, _req, deps) => { fetched = await deps.link(); return "urn:li:image:1"; } }
  });
  assert.equal(fetched, ART);
  assert.deepEqual(body.content.article, { source: SHARE, thumbnail: "urn:li:image:1", title: CARD.title, description: CARD.description });
});

test("Bluesky: an external link card with the artwork as its thumbnail", async () => {
  const request = bluesky.requestFromPost({ ...claimed("songlink"), channelId: "did:plc:1" });
  let record;
  const session = { fetchHandler: async (url, init) => {
    if (url.includes("uploadBlob")) return new Response(JSON.stringify({ blob: { ref: "thumb" } }));
    record = JSON.parse(init.body).record; return new Response(JSON.stringify({ uri: "at://did/app.bsky.feed.post/1" }));
  } };
  await bluesky.publish(session, { did: "did:plc:1", handle: "h" }, request, {
    fetchImage: async () => Buffer.from("x"), prepare: async () => ({ bytes: Buffer.from("j"), mime: "image/jpeg", width: 1, height: 1 }) });
  assert.equal(record.embed.$type, "app.bsky.embed.external");
  assert.equal(record.embed.external.uri, SHARE);
  assert.deepEqual(record.embed.external.thumb, { ref: "thumb" });
  assert.doesNotMatch(record.text, /https?:\/\//);
});

test("Mastodon: no link field, so the URL is on its own line and no media is attached (the server builds the card)", () => {
  const request = mastodon.requestFromPost({ ...claimed("songlink"), channelId: "1@mastodon.social" });
  assert.equal(request.kind, "text");
  assert.deepEqual(request.paths, []);
  assert.ok(request.text.includes(`\n${SHARE}`));
  assert.ok(request.text.length <= 500);
});

test("Pinterest: a Pin of the artwork that links to the song page", async () => {
  let body;
  await pinterest.publish({ accessToken: "t" }, { ...claimed("songlink"), title: CARD.title }, {
    call: async (_m, path, b) => { if (path === "/pins") { body = b; return { id: "9" }; } return { items: [{ id: "b1", name: "The Ras Box" }] }; } });
  assert.equal(body.link, SHARE);
  assert.deepEqual(body.media_source, { source_type: "image_url", url: ART });
});

test("radio catalog: the dev-api fetches it through the AI relay (it has no internet in the VPC)", async () => {
  const { fetchRadioCatalog } = await import("../services/dev-api-lambda/song-facts.mjs");
  const URL_ = "https://fmexmp5o52.execute-api.us-east-1.amazonaws.com/default/stashbox-radio-api-dev/radio/songs";
  let sent;
  const songs = await fetchRadioCatalog(URL_, { functionName: "elettro-brand-os-dev-ai", lambdaSend: async (input) => {
    sent = JSON.parse(Buffer.from(input.Payload).toString("utf8"));
    return { Payload: Buffer.from(JSON.stringify({ ok: true, songs: [{ song_key: "a-b" }] })) };
  } });
  assert.deepEqual(sent, { action: "radio-catalog-v1", url: URL_ });
  assert.deepEqual(songs, [{ song_key: "a-b" }]);
  await assert.rejects(fetchRadioCatalog(URL_, { functionName: "f", lambdaSend: async () => ({ Payload: Buffer.from(JSON.stringify({ ok: false, error: "URL not allowed" })) }) }), /URL not allowed/);
});

test("AI relay radio-catalog-v1: only the Stashbox Radio song list, never throws", async () => {
  const { handleEvent, catalogUrlAllowed } = await import("../services/ai-lambda/converse.mjs");
  const URL_ = "https://fmexmp5o52.execute-api.us-east-1.amazonaws.com/default/stashbox-radio-api-dev/radio/songs";
  assert.equal(catalogUrlAllowed(URL_, {}), true);
  assert.equal(catalogUrlAllowed("https://evil.example.com/radio/songs", {}), false);
  assert.equal(catalogUrlAllowed("http://fmexmp5o52.execute-api.us-east-1.amazonaws.com/default/stashbox-radio-api-dev/radio/songs", {}), false);
  assert.equal(catalogUrlAllowed("https://fmexmp5o52.execute-api.us-east-1.amazonaws.com/default/stashbox-radio-api-dev/admin", {}), false);
  const ok = await handleEvent({ action: "radio-catalog-v1", url: URL_ }, null, {}, async () => new Response(JSON.stringify({ songs: [{ song_key: "x" }] })));
  assert.deepEqual(ok, { ok: true, songs: [{ song_key: "x" }] });
  const bad = await handleEvent({ action: "radio-catalog-v1", url: "https://evil.example.com/radio/songs" }, null, {}, async () => { throw new Error("must not fetch"); });
  assert.deepEqual(bad, { ok: false, error: "URL not allowed" });
  const down = await handleEvent({ action: "radio-catalog-v1", url: URL_ }, null, {}, async () => new Response("x", { status: 502 }));
  assert.equal(down.ok, false);
});

test("planner: a song link ignores asset cooldowns from the account's other formats, and only other song links count for the song cooldown", () => {
  const settings = resolvePlannerSettings({ planner: {
    pool: { kinds: ["image", "video"], aspectRatios: [] }, sectors: [{ slug: "any", priority: 1, share: 1, match: { tagsAny: ["x"] } }],
    cooldowns: { assetDays: 30, songDays: 1, productDays: 15 }, exploration: { default: 0 }
  } });
  const asset = { id: "a1", filename: "a1.mp4", kind: "video", aspectRatioLabel: "9x16", tags: ["song:apples-and-bananas"], priority: "normal",
    eligibilityType: "evergreen", allowedDestinations: [], excludedDestinations: [], createdAt: "2026-11-01T00:00:00Z", shopifyProductId: "p1" };
  const songFacts = { "apples-and-bananas": { shareUrl: SHARE, artworkUrl: ART } };
  const account = { socialAccountId: "fb", destination: "facebook", placement: "songlink", postsPerWeek: 7, timezone: "America/New_York" };
  // The same clip went out as a Facebook Reel yesterday: it must not block the song link.
  const uses = [{ socialAccountId: "fb", placement: "reel", assetId: "a1", songKey: "apples-and-bananas", shopifyProductId: "p1", at: "2026-12-06T15:00:00Z" }];
  const plan = planWeek({ assets: [asset], accounts: [account], settings, weekStart: "2026-12-07", timeZone: "America/New_York",
    now: new Date("2026-12-02T12:00:00Z"), songFacts, uses });
  assert.ok(plan.slots.filter((s) => s.status === "planned").length >= 3, "one song, 1-day song cooldown: planned most days");
});

test("songLinkSummary says why no song link was planned", async () => {
  const { songLinkSummary } = await import("../services/dev-api-lambda/planner-v2-db.mjs");
  const plan = { slots: [{ placement: "songlink", status: "gap" }, { placement: "reel", status: "planned" }] };
  assert.deepEqual(songLinkSummary(plan, {}, { songs: 0, error: "timeout" }), { planned: 0, slots: 1, catalogSongs: 0, catalogError: "timeout", linkableSongs: 0 });
  assert.equal(songLinkSummary(plan, { a: { shareUrl: SHARE, artworkUrl: ART } }, { songs: 90 }).linkableSongs, 1);
});
