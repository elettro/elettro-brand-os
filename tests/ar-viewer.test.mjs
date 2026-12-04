import test from "node:test";
import assert from "node:assert/strict";
import { parsePath, resolveRoute, mergeSets, chunk, savings, eventRef, resolveEntry, cropUv, planeFor, pickVideo, linkButtons, withUtm, targetData } from "../apps/ar-viewer/src/logic.js";

test("parsePath reads brand and qr slug", () => {
  assert.deepEqual(parsePath("/stashbox/radio"), { brand: "stashbox", slug: "radio" });
  assert.deepEqual(parsePath("/Stashbox/"), { brand: "stashbox", slug: "" });
  assert.deepEqual(parsePath("/"), { brand: "", slug: "" });
});

test("resolveEntry covers every QR mode and the off states", () => {
  const m = { enabled: true, main: "main", qrs: {
    main: { mode: "url", url: "https://stashbox.com/radio" },
    covers: { mode: "scanner", set: "covers", manifest: "https://ar.elettro.com/stashbox/sets/covers/manifest.json" },
    clip: { mode: "experience", action: { type: "video", url: "x.mp4" } }
  } };
  assert.deepEqual(resolveEntry(m, ""), { kind: "redirect", url: "https://stashbox.com/radio" });
  assert.equal(resolveEntry(m, "covers").kind, "scanner");
  assert.equal(resolveEntry(m, "clip").kind, "experience");
  assert.equal(resolveEntry(m, "nope").kind, "unknown");
  assert.equal(resolveEntry({ enabled: false }, "x").kind, "inactive");
  assert.equal(resolveEntry(null, "x").kind, "inactive");
});

test("cropUv matches the phone-tested 9:16 values", () => {
  const { repeat, offset } = cropUv(9 / 16);
  assert.equal(repeat[0], 1);
  assert.ok(Math.abs(repeat[1] - 0.5625) < 1e-9);
  assert.ok(Math.abs(offset[1] - 0.21875) < 1e-9);
  const wide = cropUv(16 / 9);
  assert.ok(Math.abs(wide.repeat[0] - 0.5625) < 1e-9);
  assert.deepEqual(cropUv(1), { repeat: [1, 1], offset: [0, 0] });
});

test("planeFor sizes each fit mode", () => {
  assert.equal(planeFor("crop", 9 / 16, 1.2).width, 1.2);
  assert.equal(planeFor("fill", 1, 1).repeat[0], 1);
  const f = planeFor("float", 9 / 16, 1);
  assert.ok(Math.abs(f.width - 0.9) < 1e-9 && f.height === 1.6);
});

test("actions: first video drives the overlay, links become buttons with utm", () => {
  const acts = [{ type: "link", label: "Listen", url: "https://stashbox.com/radio/?song=a" }, { type: "video", url: "v.mp4" }, { type: "video", url: "w.mp4" }];
  assert.equal(pickVideo(acts).url, "v.mp4");
  assert.equal(pickVideo([]), null);
  assert.deepEqual(linkButtons(acts), [{ label: "Listen", url: "https://stashbox.com/radio/?song=a&utm_source=ar" }]);
  assert.equal(withUtm("https://x.com/?utm_source=ig"), "https://x.com/?utm_source=ig");
  assert.equal(withUtm("not a url"), "not a url");
});

test("targetData feeds the engine with names", () => {
  const out = targetData([{ target: { name: "super-funk", json: { imagePath: "https://l/x.jpg", type: "PLANAR" } } }]);
  assert.deepEqual(out, [{ imagePath: "https://l/x.jpg", type: "PLANAR", name: "super-funk" }]);
});

import { sortActions, galleryIndex } from "../apps/ar-viewer/src/logic.js";
test("sortActions picks one of each AR kind and keeps every link", () => {
  const s = sortActions([{ type: "link", label: "A", url: "https://a.test" }, { type: "model", builtin: "vinyl" }, { type: "card", title: "t", items: [] }, { type: "link", label: "B", url: "https://b.test" }]);
  assert.equal(s.model.builtin, "vinyl");
  assert.equal(s.card.title, "t");
  assert.equal(s.video, null);
  assert.deepEqual(s.links.map((l) => l.label), ["A", "B"]);
});
test("galleryIndex cycles through the pictures", () => {
  assert.equal(galleryIndex(3, 3, 0), 0);
  assert.equal(galleryIndex(3, 3, 3.1), 1);
  assert.equal(galleryIndex(3, 3, 9), 0);
  assert.equal(galleryIndex(1, 3, 100), 0);
});

test("resolveRoute: shared host, brand-owned host, unknown host", () => {
  const domains = { "ar.elettro.com": { brand: "elettro", shared: true }, "ar.stashbox.com": { brand: "stashbox" } };
  // shared host: bare address is the host's own brand, otherwise /<brand>/<slug>
  assert.deepEqual(resolveRoute("ar.elettro.com", "/", domains), { brand: "elettro", slug: "" });
  assert.deepEqual(resolveRoute("ar.elettro.com", "/stashbox", domains), { brand: "stashbox", slug: "" });
  assert.deepEqual(resolveRoute("ar.elettro.com", "/Stashbox/Covers", domains), { brand: "stashbox", slug: "covers" });
  // brand-owned host: brand from the host, first path part is the QR slug
  assert.deepEqual(resolveRoute("ar.stashbox.com", "/", domains), { brand: "stashbox", slug: "" });
  assert.deepEqual(resolveRoute("ar.stashbox.com", "/covers", domains), { brand: "stashbox", slug: "covers" });
  // unknown host or no domains file: the plain /<brand>/<slug> form, and nothing on a bare path
  assert.deepEqual(resolveRoute("localhost", "/stashbox/radio", {}), { brand: "stashbox", slug: "radio" });
  assert.deepEqual(resolveRoute("localhost", "/", null), { brand: "", slug: "" });
});

test("resolveRoute: every known address carries the scan list, the bare shared one opens all of it", () => {
  const domains = { _scan: ["elettro/ar", "stashbox/covers"], "ar.elettro.com": { brand: "elettro", shared: true }, "ar.stashbox.com": { brand: "stashbox" }, "ar.charity.org": { brand: "charity", scan: ["charity/main", "elettro/ar"] }, "ar.private.org": { brand: "private", scan: "own" } };
  const all = ["elettro/ar", "stashbox/covers"];
  assert.deepEqual(resolveRoute("ar.elettro.com", "/", domains), { brand: "elettro", slug: "", scan: all, all: true });
  assert.deepEqual(resolveRoute("ar.elettro.com", "/stashbox", domains), { brand: "stashbox", slug: "", scan: all });
  assert.deepEqual(resolveRoute("ar.stashbox.com", "/covers", domains), { brand: "stashbox", slug: "covers", scan: all });
  assert.deepEqual(resolveRoute("ar.charity.org", "/", domains), { brand: "charity", slug: "", scan: ["charity/main", "elettro/ar"] }); // a quarantined list of its own
  assert.deepEqual(resolveRoute("ar.private.org", "/", domains), { brand: "private", slug: "" }); // "own": that brand only
  assert.deepEqual(resolveRoute("localhost", "/stashbox/covers", domains), { brand: "stashbox", slug: "covers" }); // unknown host: no merging
});

test("mergeSets: prefixes names per brand, same cover = earlier brand wins", () => {
  const trig = (id, name) => ({ id, name, target: { name, json: {} }, actions: [] });
  const m = mergeSets([
    { brand: "elettro", set: { triggers: [trig("im-waiting", "im-waiting"), trig("let-me-down", "let-me-down")] } },
    { brand: "stashbox", set: { triggers: [trig("im-waiting", "im-waiting"), trig("super-funk", "super-funk")] } }
  ]);
  assert.deepEqual(m.triggers.map((x) => x.id), ["elettro--im-waiting", "elettro--let-me-down", "stashbox--super-funk"]);
  assert.deepEqual(m.triggers.map((x) => x.target.name), ["elettro--im-waiting", "elettro--let-me-down", "stashbox--super-funk"]);
  assert.equal(mergeSets([]).triggers.length, 0);
  assert.equal(mergeSets([{ brand: "x", set: null }]).triggers.length, 0);
});

test("sortActions picks the form", () => {
  const s = sortActions([{ type: "form", title: "t", fields: [] }, { type: "link", label: "A", url: "https://a.test" }]);
  assert.equal(s.form.title, "t");
  assert.equal(s.card, null);
});

test("chunk splits a list into groups of at most n", () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5, 6, 7], 5), [[1, 2, 3, 4, 5], [6, 7]]);
  assert.deepEqual(chunk([1, 2, 3], 5), [[1, 2, 3]]);
  assert.deepEqual(chunk([], 5), []);
  assert.deepEqual(chunk([1, 2, 3], 0), [[1], [2], [3]]); // a bad size never loops forever
});

test("savings: what a system saves a year and when it pays back", () => {
  const r = savings({ use: 3200, kwp: 1, selfUse: 0.85, yieldPerKwp: 900, pricePerKwh: 0.35, price: 1379 });
  assert.equal(Math.round(r.perYear), 268);
  assert.equal(Math.round(r.years), 5);
  // a house that uses less than the system makes is capped by what it uses
  assert.equal(Math.round(savings({ use: 500, kwp: 2, selfUse: 0.8, yieldPerKwp: 900, pricePerKwh: 0.4, price: 1000 }).perYear), 200);
  assert.equal(savings({ use: 0, kwp: 1, selfUse: 1, yieldPerKwp: 900, pricePerKwh: 0.3, price: 100 }).years, null);
});

test("withUtm leaves call and email links alone", () => {
  assert.equal(withUtm("tel:+4915259725120"), "tel:+4915259725120");
  assert.equal(withUtm("mailto:a@b.de"), "mailto:a@b.de");
  assert.match(withUtm("https://x.test/a"), /utm_source=ar/);
});

test("eventRef gives the counter the brand and the published id", () => {
  assert.deepEqual(eventRef({ id: "solarmeister--lieferung", brand: "solarmeister" }, "elettro"), { brand: "solarmeister", trigger: "lieferung" });
  assert.deepEqual(eventRef({ id: "im-waiting" }, "elettro"), { brand: "elettro", trigger: "im-waiting" }); // a single-brand set has no prefix
  assert.deepEqual(eventRef({ id: "a--b", brand: "x" }, "elettro"), { brand: "x", trigger: "a--b" }); // only its own prefix is removed
});

test("localizeUrls points known AR hosts at the visitor's own address and leaves other links alone", async () => {
  const { localizeUrls } = await import("../apps/ar-viewer/src/logic.js");
  const hosts = new Set(["ar.elettro.com", "ar.stashbox.com"]);
  const origin = "https://ar.stashbox.com";
  const set = {
    qrs: { covers: { mode: "scanner", manifest: "https://ar.elettro.com/stashbox/sets/covers/manifest.json" }, main: { mode: "url", url: "https://stashbox.com/radio?x=1" } },
    triggers: [{ target: { json: { imagePath: "https://ar.elettro.com/stashbox/targets/a.jpg?v=2", properties: { top: 0 } } }, actions: [{ url: "https://AR.Elettro.com/stashbox/media/a.mp4#t=1" }, { url: "rel/b.mp4" }] }],
    n: 3, ok: true, none: null
  };
  const out = localizeUrls(set, hosts, origin);
  assert.equal(out.qrs.covers.manifest, "https://ar.stashbox.com/stashbox/sets/covers/manifest.json");
  assert.equal(out.qrs.main.url, "https://stashbox.com/radio?x=1");
  assert.equal(out.triggers[0].target.json.imagePath, "https://ar.stashbox.com/stashbox/targets/a.jpg?v=2");
  assert.equal(out.triggers[0].actions[0].url, "https://ar.stashbox.com/stashbox/media/a.mp4#t=1");
  assert.equal(out.triggers[0].actions[1].url, "rel/b.mp4");
  assert.deepEqual([out.n, out.ok, out.none], [3, true, null]);
  assert.equal(set.qrs.covers.manifest.startsWith("https://ar.elettro.com"), true, "input is not mutated");
});

import { songButtons, nearestToCentre, rememberSong, forgetSong, swipeSettle, SWIPE_OPEN_PX, sameOriginClip } from "../apps/ar-viewer/src/logic.js";
test("a Radio song gives Listen and Buy buttons before any hand-added link", () => {
  const song = { type: "song", listen: "https://stashbox.com/radio/?song=a", buy: "https://stashbox.ai/search?q=a" };
  assert.deepEqual(songButtons(song).map((b) => b.label), ["Listen", "Buy"]);
  assert.equal(songButtons(song)[0].url, "https://stashbox.com/radio/?song=a&utm_source=ar");
  assert.deepEqual(songButtons({ listen: "https://stashbox.com/radio/?song=a" }).map((b) => b.label), ["Listen"]);
  const s = sortActions([{ type: "link", label: "Tickets", url: "https://t.test" }, song]);
  assert.equal(s.song, song);
  assert.deepEqual(s.links.map((b) => b.label), ["Listen", "Buy", "Tickets"]);
});

test("in a grid, the cover nearest the middle of the screen wins", () => {
  assert.equal(nearestToCentre([{ name: "left", x: -0.6, y: 0 }, { name: "mid", x: 0.1, y: -0.1 }, { name: "top", x: 0, y: 0.7 }]), "mid");
  assert.equal(nearestToCentre([{ name: "behind", x: 0, y: 0, z: 1.2 }, { name: "far", x: 0.9, y: 0.9, z: 0.5 }]), "far");
  assert.equal(nearestToCentre([null, { name: "nan", x: NaN, y: 0 }]), "");
  assert.equal(nearestToCentre([]), "");
});

test("the Scanned songs list keeps the newest scan first, each song once, capped", () => {
  let list = [];
  list = rememberSong(list, { key: "a", title: "A" });
  list = rememberSong(list, { key: "b", title: "B" });
  list = rememberSong(list, { key: "a", title: "A again" });
  assert.deepEqual(list.map((e) => e.title), ["A again", "B"]);
  assert.equal(rememberSong(list, { title: "no key" }).length, 2);
  assert.deepEqual(rememberSong("junk", { key: "x" }).map((e) => e.key), ["x"]);
  let big = [];
  for (let i = 0; i < 120; i++) big = rememberSong(big, { key: "k" + i }, 100);
  assert.equal(big.length, 100);
  assert.equal(big[0].key, "k119");
});

import { listenUrl } from "../apps/ar-viewer/src/logic.js";

test("inside the Stashbox app, Listen hands the song to the app's player", () => {
  const listen = "https://stashbox.com/radio/?song=palm-trees%20live";
  assert.equal(listenUrl(listen, "stashbox"), "stashboxradio://song/palm-trees%20live");
  assert.equal(listenUrl(listen, ""), "https://stashbox.com/radio/?song=palm-trees+live&utm_source=ar");
  assert.equal(listenUrl("https://stashbox.com/radio/", "stashbox"), "https://stashbox.com/radio/?utm_source=ar"); // no song key: unchanged
  const s = sortActions([{ type: "song", listen, buy: "https://shop.example/p" }], "stashbox");
  assert.deepEqual(s.links.map((b) => b.url), ["stashboxradio://song/palm-trees%20live", "stashboxradio://shop/palm-trees%20live"]);
  assert.deepEqual(sortActions([{ type: "song", listen, buy: "https://shop.example/p" }]).links.map((b) => b.url)[1], "https://shop.example/p?utm_source=ar");
});

import { withSongTime } from "../apps/ar-viewer/src/logic.js";

test("Listen in the app carries on from where the scanner was", () => {
  assert.equal(withSongTime("stashboxradio://song/a", 42.537), "stashboxradio://song/a?t=42.5");
  assert.equal(withSongTime("stashboxradio://song/a?t=9", 12), "stashboxradio://song/a?t=12");
  assert.equal(withSongTime("stashboxradio://song/a", 0.4), "stashboxradio://song/a"); // just started: from the top
  assert.equal(withSongTime("https://stashbox.com/radio/?song=a", 42), "https://stashbox.com/radio/?song=a");
});

test("forgetSong takes one song off the scanned playlist", () => {
  const list = [{ key: "a" }, { key: "b" }, null, { key: "c" }];
  assert.deepEqual(forgetSong(list, "b").map((e) => e.key), ["a", "c"]);
  assert.deepEqual(forgetSong(list, "zz").map((e) => e.key), ["a", "b", "c"]);
  assert.deepEqual(forgetSong(null, "a"), []);
});

test("swipeSettle: a short swipe left opens the trash button, a long one deletes, a swipe back closes", () => {
  assert.equal(swipeSettle(-60, 320), "open");
  assert.equal(swipeSettle(-20, 320), "closed");
  assert.equal(swipeSettle(-220, 320), "delete");
  assert.equal(swipeSettle(60, 320, true), "closed"); // open row swiped back right
  assert.equal(swipeSettle(-10, 320, true), "open");
  assert.equal(SWIPE_OPEN_PX, 84);
});

test("sameOriginClip moves Radio clips onto the AR host, leaves everything else alone", () => {
  const clip = "https://d34ez960394y8w.cloudfront.net/songs/stashbox/tracks/x/clip.mp4";
  assert.equal(sameOriginClip(clip, "https://ar.stashbox.com"), "https://ar.stashbox.com/songs/stashbox/tracks/x/clip.mp4");
  assert.equal(sameOriginClip("https://other.test/songs/a.mp4", "https://ar.stashbox.com"), "https://other.test/songs/a.mp4");
  assert.equal(sameOriginClip("https://d34ez960394y8w.cloudfront.net/other/a.mp4", "https://ar.stashbox.com"), "https://d34ez960394y8w.cloudfront.net/other/a.mp4");
  assert.equal(sameOriginClip(clip, "http://localhost:8080"), clip); // local testing keeps the CDN address
  assert.equal(sameOriginClip("not a url", "https://ar.stashbox.com"), "not a url");
});

import { scanHint, SCAN_HINT_MAX } from "../apps/ar-viewer/src/logic.js";

test("scan hint shows 5 times, then never; never again after its X", () => {
  let saved = null;
  const shows = [];
  for (let i = 0; i < 7; i++) {
    const r = scanHint(saved);
    shows.push(r.show);
    saved = JSON.stringify(r.save);
  }
  assert.equal(SCAN_HINT_MAX, 5);
  assert.deepEqual(shows, [true, true, true, true, true, false, false]);
  assert.equal(scanHint(JSON.stringify({ shown: 1, closed: true })).show, false);
  assert.equal(scanHint("not json").show, true);
});
