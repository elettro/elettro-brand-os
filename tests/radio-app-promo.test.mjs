import test from "node:test";
import assert from "node:assert/strict";
import { postFacts, templateCopy, validateCopy, radioAppLine, songLinkCopy } from "../services/dev-api-lambda/copywriter.mjs";

const links = { radio: "https://stashbox.com/radio/", merchStore: "https://stashbox.ai", booking: { page: "https://stashbox.com/booking" } };
const song = { id: "a1", filename: "dylan.mp4", kind: "video", tags: ["stashbox-does-dylan", "song:tangled-up-in-blue", "live"], title: "Tangled Up in Blue" };
const APP = /Stashbox Radio app|Stashbox Radio with you|Stashbox Radio is on iPhone/;

test("radioAppLine: Stashbox only, about one seed in three, same answer for the same seed", () => {
  let hits = 0;
  for (let i = 0; i < 600; i++) if (radioAppLine(`slot-${i}`)) hits += 1;
  assert.ok(hits > 150 && hits < 250, `hits ${hits}`);
  assert.equal(radioAppLine("slot-1"), radioAppLine("slot-1"));
  for (let i = 0; i < 50; i++) assert.equal(radioAppLine(`slot-${i}`, "therasbox"), null);
});

test("Stashbox template posts carry the app line on some posts, never on plain posts or merch, and stay valid", () => {
  let withApp = 0;
  for (let i = 0; i < 90; i++) {
    for (const destination of ["instagram", "facebook", "threads", "bluesky", "mastodon", "x"]) {
      const f = { ...postFacts(song, { sector: "live-shows", destination, placement: "post", synthetic: false }, {}, links), brandSlug: "stashbox" };
      const copy = templateCopy(f, `seed-${i}`);
      if (APP.test(copy.caption || "")) withApp += 1;
      assert.deepEqual(validateCopy(copy, f), [], `${destination}: ${copy.caption}`);
      assert.ok(!/apps\.apple\.com/.test(copy.caption || ""), "no App Store URL");
      const plain = { ...postFacts(song, { sector: "live-shows", destination, placement: "post", synthetic: false }, {}, links, { promotional: false }), brandSlug: "stashbox" };
      assert.ok(!APP.test(templateCopy(plain, `seed-${i}`).caption || ""), "plain post");
    }
    const tee = { id: "m1", filename: "tee.jpg", kind: "image", tags: ["merch"], title: "Tee" };
    const mf = { ...postFacts(tee, { sector: "merch", destination: "instagram", placement: "post", synthetic: false }, {}, links), brandSlug: "stashbox" };
    assert.ok(!APP.test(templateCopy(mf, `seed-${i}`).caption), "merch");
  }
  assert.ok(withApp > 90 && withApp < 270, `with app ${withApp} of 540`);
});

test("other brands never get the app line", () => {
  for (let i = 0; i < 60; i++) {
    const f = { ...postFacts(song, { sector: "live-shows", destination: "facebook", placement: "post", synthetic: false }, {}, links), brandSlug: "therasbox" };
    assert.ok(!APP.test(templateCopy(f, `seed-${i}`)?.caption || ""));
  }
});

test("Stashbox song link posts sometimes carry the app line; The Ras Box never", () => {
  const asset = { id: "c", tags: ["song:one-love"], filename: "x.jpg" };
  const songFacts = { "one-love": { title: "One Love", artist: "Stashbox", shareUrl: "https://stashbox.com/radio/song/one-love/", artworkUrl: "https://x/y.jpg" } };
  let stash = 0;
  for (let i = 0; i < 90; i++) {
    const s = songLinkCopy(asset, { slotId: `s${i}`, destination: "mastodon" }, songFacts, "stashbox");
    if (APP.test(s.caption)) stash += 1;
    assert.ok(s.caption.length + 45 <= 500);
    assert.ok(!APP.test(songLinkCopy(asset, { slotId: `s${i}`, destination: "facebook" }, songFacts, "therasbox").caption));
  }
  assert.ok(stash > 10 && stash < 60, `stashbox ${stash}`);
});

test("Stashbox template wordings: three variations per spot, never 'null' or 'undefined', all pass validateCopy", () => {
  const noSong = { id: "n1", filename: "clip.mp4", kind: "video", tags: ["live"], title: "" };
  const tee = { id: "m1", filename: "tee.jpg", kind: "image", tags: ["merch"], title: "Rastaman Tee" };
  const cases = [["live-shows", song], ["radio", song], ["radio", noSong], ["streaming", song], ["streaming", noSong], ["merch", tee], ["live-shows", noSong]];
  for (const [sector, asset] of cases) {
    for (const destination of ["instagram", "facebook", "bluesky", "pinterest", "youtube"]) {
      const seen = new Set();
      for (let i = 0; i < 60; i++) {
        const f = { ...postFacts(asset, { sector, destination, placement: "post", synthetic: false }, {}, links), brandSlug: "stashbox" };
        const copy = templateCopy(f, `v-${i}`);
        const text = [copy.caption, copy.title, copy.description].filter(Boolean).join("\n");
        assert.ok(!/\bnull\b|\bundefined\b/.test(text), `${sector}/${destination}: ${text}`);
        assert.deepEqual(validateCopy(copy, f), [], `${sector}/${destination}: ${text}`);
        seen.add(copy.caption || copy.description);
      }
      assert.ok(seen.size >= 3, `${sector}/${destination}: only ${seen.size} different captions`);
    }
  }
});
