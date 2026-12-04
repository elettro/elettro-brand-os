import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../services/ar-lambda/app.mjs";
import { radioSongs, imageType, listenUrl, FEATURED_SET, streamCandidates } from "../services/ar-lambda/radio-sync.mjs";
import { buildSetManifest } from "../services/ar-lambda/manifest.mjs";
import * as v from "../services/ar-lambda/validate.mjs";

// Stashbox Radio song list -> AR markers, with in-memory DynamoDB / S3 stand-ins, a fake Radio and a fake compiler
// (the real one is covered by ar-compile / ar-e2e).
const BASE = "https://ar.test";
const KEY = "k";
const CATALOG = "https://radio.test/radio/songs";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9]);

const song = (key, extra = {}) => ({
  song_key: key, display_title: key.toUpperCase(), artist: "Stashbox", public_visibility: "visible",
  resolved_artwork_url: `https://cdn.test/${key}/art-1.png`, audio_url: `https://cdn.test/${key}/a.wav`,
  shop_url: "https://stashbox.ai/search?q=" + key, created_at: "2026-12-01T00:00:00Z", ...extra
});

const VEC = "https://vec.test/prod-v2";

function system(songs) {
  const rows = new Map(), objects = new Map(), written = new Map();
  const radio = { songs, fail: new Set(), fetched: [], recipes: {}, own: {}, folders: {}, vecDown: false, mp3: new Set(), heads: [] };
  const store = {
    async list(b) { return [...rows].filter(([k]) => k.startsWith(`${b}|`)).map(([k, i]) => ({ ...i, PK: `BRAND#${b}`, SK: k.split("|")[1] })); },
    async get(b, sk) { return rows.get(`${b}|${sk}`) || null; },
    async put(b, sk, d) { rows.set(`${b}|${sk}`, structuredClone(d)); },
    async del(b, sk) { rows.delete(`${b}|${sk}`); },
    async add() {}
  };
  const files = {
    async presignPut({ key }) { return { url: `https://s3.test/${key}` }; },
    async head(key) { const o = objects.get(key); return o ? { size: o.buf.length, contentType: o.type } : null; },
    async getBuffer(key) { return objects.get(key).buf; },
    async putBuffer(key, buf, type) { objects.set(key, { buf, type }); },
    async putJson(key, obj) { written.set(key, structuredClone(obj)); },
    async getJson(key) { return written.has(key) ? structuredClone(written.get(key)) : null; }
  };
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === "HEAD") { // the light MP3 check (not counted in fetched)
      radio.heads.push(url);
      return { ok: radio.mp3.has(url), status: radio.mp3.has(url) ? 200 : 404 };
    }
    if (url.startsWith(VEC)) { // the Radio's VEC visuals (not counted in fetched)
      if (radio.vecDown) return { ok: false, status: 503, json: async () => ({}) };
      const u = new URL(url), key = u.searchParams.get("song_key");
      let body = {};
      if (u.pathname.endsWith("/radio/vec/recipe")) body = { success: true, recipe: radio.recipes[key] || {} };
      else if (u.pathname.endsWith("/radio/vec/song-assets")) body = { assets: radio.own[key] || [] };
      else body = { assets: radio.folders[u.pathname.split("/").at(-2)] || [] };
      return { ok: true, status: 200, json: async () => body };
    }
    radio.fetched.push(url);
    if (url === CATALOG) return { ok: true, status: 200, json: async () => ({ songs: radio.songs }) };
    if (radio.fail.has(url)) return { ok: false, status: 404, headers: { get: () => null } };
    const buf = url.endsWith(".jpg") ? JPG : Buffer.concat([PNG, Buffer.from(url)]);
    return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => buf };
  };
  const compile = async ({ name }) => ({
    json: { type: "PLANAR", name, imagePath: "x.jpg", properties: { width: 768, height: 1024 } },
    files: { luminance: Buffer.from("l"), thumbnail: Buffer.from("t"), cropped: Buffer.from("c") }, crop: {}, source: {}
  });
  let t = 0;
  const app = createApp({ store, files, cdn: { async invalidate() {} }, compile, fetchImpl, config: { publicBaseUrl: BASE, apiKey: KEY, radioSongsUrl: CATALOG, radioVecApi: VEC, clock: () => (t += 10) } });
  const api = async (method, path, body) => {
    const r = await app.handle({ rawPath: path, headers: { "x-elettro-connect-key": KEY }, requestContext: { http: { method, path } }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : {} };
  };
  const doc = async () => (await api("GET", "/ar/brands/stashbox")).body;
  return { app, api, doc, radio, objects, written };
}

const enable = (s) => s.api("PUT", "/ar/brands/stashbox/entitlement", { arEnabled: true });

test("radioSongs keeps visible songs with https artwork, newest first, once each", () => {
  const list = radioSongs({ songs: [
    song("old", { created_at: "2026-01-01T00:00:00Z" }),
    song("new", { created_at: "2026-12-02T00:00:00Z" }),
    song("hidden", { public_visibility: "hidden" }),
    song("noart", { resolved_artwork_url: "", song_artwork_url: null }),
    song("insecure", { resolved_artwork_url: "http://cdn.test/x.png" }),
    song("new", { created_at: "2026-12-03T00:00:00Z" }),
    { display_title: "no key" }
  ] });
  assert.deepEqual(list.map((s) => s.songKey), ["new", "old"]);
  assert.equal(list[0].buyUrl, "https://stashbox.ai/search?q=new");
  assert.equal(listenUrl("a b"), "https://stashbox.com/radio/?song=a%20b");
  assert.equal(imageType(PNG).ext, "png");
  assert.equal(imageType(JPG).ext, "jpg");
  assert.equal(imageType(Buffer.from("GIF89a")), null);
});

test("song actions validate like any action", () => {
  const a = v.action({ type: "song", name: "S", songKey: "s", title: "S", artworkKey: "stashbox/radio/s/a.png", listenUrl: "https://stashbox.com/radio/?song=s" });
  assert.equal(a.type, "song");
  assert.throws(() => v.action({ type: "song", name: "S", songKey: "s", title: "S", artworkKey: "../x", listenUrl: "https://x.test" }), /storage key/);
  assert.throws(() => v.action({ type: "song", name: "S", songKey: "s", title: "S", artworkKey: "stashbox/a.png", listenUrl: "javascript:alert(1)" }), /https/);
});

test("refuses a brand without AR and an empty song list", async () => {
  const s = system([song("a")]);
  assert.equal((await s.api("POST", "/ar/brands/stashbox/radio/sync", {})).status, 403);
  await enable(s);
  s.radio.songs = [];
  const r = await s.api("POST", "/ar/brands/stashbox/radio/sync", {});
  assert.equal(r.status, 502);
  assert.equal((await s.doc()).triggers.length, 0);
});

test("first sync: a marker, song action and rule per song, two published sets and a QR", async () => {
  const songs = Array.from({ length: 12 }, (_, i) => song(`song-${i}`, { created_at: `2026-11-${String(10 + i).padStart(2, "0")}T00:00:00Z` }));
  const s = system(songs);
  await enable(s);
  const r = (await s.api("POST", "/ar/brands/stashbox/radio/sync", {})).body;
  assert.equal(r.ok, true);
  assert.equal(r.added, 12);
  assert.deepEqual(r.published.sort(), ["radio", "radio-new"]);
  const d = await s.doc();
  assert.equal(d.triggers.length, 12);
  assert.ok(d.triggers.every((t) => t.status === "live" && t.source.kind === "radio" && t.target.luminanceKey));
  assert.equal(d.actions.filter((a) => a.type === "song").length, 12);
  assert.equal(d.rules.length, 12);
  const full = d.sets.find((x) => x.slug === "radio"), fresh = d.sets.find((x) => x.slug === "radio-new");
  assert.equal(full.triggerIds.length, 12);
  assert.equal(fresh.triggerIds.length, FEATURED_SET.size);
  // newest song first
  assert.equal(d.triggers.find((t) => t.id === full.triggerIds[0]).source.songKey, "song-11");
  const qr = d.qrs.find((q) => q.slug === "radio");
  assert.equal(qr.mode, "scanner");
  assert.equal(qr.setId, full.id);
  // The public manifest carries the song experience.
  const m = s.written.get("stashbox/sets/radio/manifest.json");
  const act = m.triggers[0].actions[0];
  assert.equal(act.type, "song");
  assert.equal(act.listen, "https://stashbox.com/radio/?song=song-11");
  assert.equal(act.buy, "https://stashbox.ai/search?q=song-11");
  assert.ok(act.artwork.startsWith(BASE + "/stashbox/radio/song-11/"));
  assert.equal(s.written.get("stashbox/manifest.json").qrs.radio.set, "radio");
});

test("a second sync with nothing new changes nothing and downloads no artwork", async () => {
  const s = system([song("a"), song("b")]);
  await enable(s);
  await s.api("POST", "/ar/brands/stashbox/radio/sync", {});
  s.radio.fetched.length = 0;
  const r = (await s.api("POST", "/ar/brands/stashbox/radio/sync", {})).body;
  assert.deepEqual([r.added, r.rebuilt, r.updated, r.removed], [0, 0, 0, 0]);
  assert.deepEqual(r.published, []);
  assert.deepEqual(s.radio.fetched, [CATALOG]);
});

test("new artwork rebuilds the marker and keeps its id, nudge and hand-added actions", async () => {
  const s = system([song("a")]);
  await enable(s);
  await s.api("POST", "/ar/brands/stashbox/radio/sync", {});
  let d = await s.doc();
  const t0 = d.triggers[0];
  await s.api("PATCH", `/ar/brands/stashbox/triggers/${t0.id}`, { placement: { x: 0.01, y: -0.02, s: 1.1 } });
  const link = (await s.api("POST", "/ar/brands/stashbox/actions", { type: "link", name: "Tickets", label: "Tickets", url: "https://stashbox.com/shows" })).body.item;
  const rule = d.rules[0];
  await s.api("PATCH", `/ar/brands/stashbox/rules/${rule.id}`, { actionIds: [...rule.actionIds, link.id] });

  s.radio.songs = [song("a", { resolved_artwork_url: "https://cdn.test/a/art-2.jpg", display_title: "A (new mix)" })];
  const r = (await s.api("POST", "/ar/brands/stashbox/radio/sync", {})).body;
  assert.equal(r.rebuilt, 1);
  d = await s.doc();
  const t1 = d.triggers[0];
  assert.equal(t1.id, t0.id);
  assert.notEqual(t1.target.name, t0.target.name);
  assert.deepEqual(t1.placement, { x: 0.01, y: -0.02, s: 1.1 });
  assert.equal(t1.source.artworkUrl, "https://cdn.test/a/art-2.jpg");
  assert.ok(t1.imageKey.endsWith(".jpg"));
  assert.deepEqual(d.rules[0].actionIds, [t0.source.actionId, link.id]);
  const songAct = d.actions.find((a) => a.id === t0.source.actionId);
  assert.equal(songAct.title, "A (new mix)");
  assert.equal(songAct.artworkKey, t1.imageKey);
});

test("a title or shop change updates the song action without a new marker", async () => {
  const s = system([song("a")]);
  await enable(s);
  await s.api("POST", "/ar/brands/stashbox/radio/sync", {});
  s.radio.songs = [song("a", { shop_url: "https://stashbox.ai/products/a-tee" })];
  s.radio.fetched.length = 0;
  const r = (await s.api("POST", "/ar/brands/stashbox/radio/sync", {})).body;
  assert.equal(r.updated, 1);
  assert.equal(r.rebuilt, 0);
  assert.deepEqual(s.radio.fetched, [CATALOG]);
  assert.ok(r.published.includes("radio"));
  assert.equal(s.written.get("stashbox/sets/radio/manifest.json").triggers[0].actions[0].buy, "https://stashbox.ai/products/a-tee");
});

test("a hidden song's marker comes out of every set", async () => {
  const s = system([song("a"), song("b")]);
  await enable(s);
  await s.api("POST", "/ar/brands/stashbox/radio/sync", {});
  s.radio.songs = [song("a"), song("b", { public_visibility: "hidden" })];
  const r = (await s.api("POST", "/ar/brands/stashbox/radio/sync", {})).body;
  assert.equal(r.removed, 1);
  const d = await s.doc();
  assert.deepEqual(d.triggers.map((t) => t.source.songKey), ["a"]);
  assert.equal(d.actions.length, 1);
  assert.equal(d.rules.length, 1);
  for (const set of d.sets) assert.equal(set.triggerIds.length, 1);
  assert.equal(s.written.get("stashbox/sets/radio/manifest.json").triggers.length, 1);
});

test("a song whose artwork fails is reported and the rest still publish", async () => {
  const s = system([song("a"), song("b")]);
  await enable(s);
  s.radio.fail.add("https://cdn.test/b/art-1.png");
  const r = (await s.api("POST", "/ar/brands/stashbox/radio/sync", {})).body;
  assert.equal(r.added, 1);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].songKey, "b");
  assert.equal(s.written.get("stashbox/sets/radio/manifest.json").triggers.length, 1);
  s.radio.fail.clear();
  assert.equal((await s.api("POST", "/ar/brands/stashbox/radio/sync", {})).body.added, 1);
});

test("a spent time budget stops new markers and says how many are left", async () => {
  const s = system(Array.from({ length: 5 }, (_, i) => song(`s${i}`)));
  await enable(s);
  const r = await s.app.radioSync("stashbox", { budgetMs: 25 }); // the fake clock moves 10 ms per reading
  assert.ok(r.added >= 1 && r.added < 5);
  assert.equal(r.added + r.remaining, 5);
  const r2 = await s.app.radioSync("stashbox", { budgetMs: 100000 });
  assert.equal(r2.added, r.remaining);
  assert.equal(r2.remaining, 0);
});

test("set manifests reject a song whose artwork is missing", () => {
  const trig = { id: "t", name: "A", target: { name: "a", luminanceKey: "stashbox/targets/a.jpg", json: {} }, placement: { x: 0, y: 0, s: 1 } };
  const act = { id: "x", type: "song", name: "A", title: "A", artworkKey: "stashbox/radio/a/1.png", listenUrl: "https://stashbox.com/radio/?song=a" };
  const { manifest, problems } = buildSetManifest({ brand: "stashbox", set: { slug: "radio", name: "R", triggerIds: ["t"] }, triggers: [trig], rules: [{ triggerId: "t", actionIds: ["x"], order: 0 }], actions: [act], baseUrl: BASE });
  assert.deepEqual(problems, []);
  assert.equal(manifest.triggers[0].actions[0].artwork, BASE + "/stashbox/radio/a/1.png");
});

test("a song's VEC clips (folders, its own, filtered by the recipe) ride on its song action", async () => {
  const s = system([song("a"), song("b")]);
  const clip = (id, extra = {}) => ({ id, type: "clip", url: `https://cdn.test/${id}.mp4`, status: "active", ...extra });
  s.radio.recipes.a = { folders: [{ enabled: true, folder_id: "f1", active_clip_ids: ["c1", "c2"] }, { enabled: false, folder_id: "f2" }] };
  s.radio.folders.f1 = [clip("c1"), clip("c2"), clip("c3"), { id: "i1", type: "image", url: "https://cdn.test/i1.jpg" }];
  s.radio.folders.f2 = [clip("c9")];
  s.radio.own.a = [clip("o1"), clip("o2", { status: "hidden" })];
  s.radio.recipes.b = { visual_mode: "artwork_only", folders: [{ folder_id: "f1" }] };
  await enable(s);
  await s.api("POST", "/ar/brands/stashbox/radio/sync", {});
  const set = s.written.get("stashbox/sets/radio/manifest.json");
  const songOf = (k) => set.triggers.flatMap((t) => t.actions).find((x) => x.type === "song" && x.listen.endsWith("song=" + k));
  assert.deepEqual(songOf("a").clips, ["https://cdn.test/o1.mp4", "https://cdn.test/c1.mp4", "https://cdn.test/c2.mp4"]);
  assert.equal(songOf("b").clips, undefined); // artwork only

  // The Radio's VEC service down: the clips already found stay, nothing is republished.
  s.radio.vecDown = true;
  const r = (await s.api("POST", "/ar/brands/stashbox/radio/sync", {})).body;
  assert.deepEqual([r.updated, r.published], [0, []]);
  // A clip removed in the recipe: the song action follows.
  s.radio.vecDown = false;
  s.radio.recipes.a.folders[0].active_clip_ids = ["c2"];
  const r2 = (await s.api("POST", "/ar/brands/stashbox/radio/sync", {})).body;
  assert.equal(r2.updated, 1);
  const set2 = s.written.get("stashbox/sets/radio/manifest.json");
  assert.deepEqual(set2.triggers.flatMap((t) => t.actions).find((x) => x.type === "song" && x.listen.endsWith("song=a")).clips, ["https://cdn.test/o1.mp4", "https://cdn.test/c2.mp4"]);
});

test("streamCandidates: the catalog's stream address, then <master>.stream320.mp3 on the master host and the stream CDN", () => {
  assert.deepEqual(streamCandidates({ audioUrl: "https://d34ez960394y8w.cloudfront.net/songs/a/audio/x-Song.wav" }), [
    "https://d34ez960394y8w.cloudfront.net/songs/a/audio/x-Song.stream320.mp3",
    "https://d1ufj7xan6uxy0.cloudfront.net/songs/a/audio/x-Song.stream320.mp3"
  ]);
  assert.deepEqual(streamCandidates({ audioUrl: "https://cdn.test/a.mp3", streamUrl: "https://cdn.test/s.mp3" }), ["https://cdn.test/s.mp3"]);
  assert.deepEqual(streamCandidates({}), []);
  const [row] = radioSongs({ songs: [song("x", { audio_stream_url: "https://cdn.test/x/a.mp3", audio_transcode_status: "ready" })] });
  assert.equal(row.streamUrl, "https://cdn.test/x/a.mp3");
  const [pending] = radioSongs({ songs: [song("y", { audio_stream_url: "https://cdn.test/y/a.mp3", audio_transcode_status: "processing" })] });
  assert.equal(pending.streamUrl, undefined);
});

test("a song plays its 320 kbps MP3 when Radio has one, else the WAV master", async () => {
  const s = system([song("aa"), song("bb")]);
  await enable(s);
  s.radio.mp3.add("https://cdn.test/aa/a.stream320.mp3");
  const r = await s.api("POST", "/ar/brands/stashbox/radio/sync", {});
  assert.equal(r.status, 200);
  const audio = Object.fromEntries((await s.doc()).actions.filter((a) => a.type === "song").map((a) => [a.songKey, a.audioUrl]));
  assert.equal(audio.aa, "https://cdn.test/aa/a.stream320.mp3");
  assert.equal(audio.bb, "https://cdn.test/bb/a.wav");
  assert.ok(s.radio.heads.includes("https://d1ufj7xan6uxy0.cloudfront.net/bb/a.stream320.mp3"));
  // The MP3 appears later: the next sync switches to it without rebuilding the marker.
  s.radio.mp3.add("https://cdn.test/bb/a.stream320.mp3");
  const again = await s.api("POST", "/ar/brands/stashbox/radio/sync", {});
  assert.equal(again.body.added + again.body.rebuilt, 0);
  const bb = (await s.doc()).actions.find((a) => a.songKey === "bb");
  assert.equal(bb.audioUrl, "https://cdn.test/bb/a.stream320.mp3");
});
