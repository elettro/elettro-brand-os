import test from "node:test";
import assert from "node:assert/strict";
import { heightFromHang, formatHeight, formatHang, poseFeatures, JumpTracker, clipTimings, lensFor } from "../apps/ar-viewer/src/lens/jump-meter/jump-core.js";

test("height comes from hang time (h = g t^2 / 8)", () => {
  assert.ok(Math.abs(heightFromHang(0.8) - 0.7848) < 1e-9);
  assert.equal(heightFromHang(0), 0);
  assert.equal(heightFromHang(-1), 0);
  assert.equal(heightFromHang("x"), 0);
});

test("formats feet/inches, metres and hang time", () => {
  assert.equal(formatHeight(0.7848), `2' 7"`);
  assert.equal(formatHeight(0.3048), `1' 0"`);
  assert.equal(formatHeight(0.7848, "m"), "0.78 m");
  assert.equal(formatHang(0.8234), "0.82s");
});

function landmarks({ footY = 0.9, shoulderY = 0.4, vis = 0.9 } = {}) {
  const lm = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: vis }));
  lm[0] = { x: 0.5, y: shoulderY - 0.08, visibility: vis };
  for (const i of [11, 12]) lm[i] = { x: 0.5, y: shoulderY, visibility: vis };
  for (const i of [23, 24]) lm[i] = { x: 0.5, y: (shoulderY + footY) / 2, visibility: vis };
  for (const i of [27, 28, 29, 30, 31, 32]) lm[i] = { x: 0.5, y: footY - (i < 29 ? 0.01 : 0), visibility: vis };
  return lm;
}

test("poseFeatures reads the lower foot and body length, and refuses unseen feet", () => {
  const f = poseFeatures(landmarks(), 1000, 1000);
  assert.equal(f.ok, true);
  assert.equal(f.footY, 900);
  assert.ok(f.bodyLen > 490 && f.bodyLen < 500);
  assert.equal(poseFeatures(landmarks({ vis: 0.1 }), 1000, 1000).ok, false);
  assert.equal(poseFeatures([], 10, 10).ok, false);
});

// A jumper bouncing: on the bed for `contact` s, then a parabola lasting `hang` s. Body length 500 px, ground y = 900.
function simulate(tracker, hangs, { fps = 30, contact = 0.4, lift = (h) => (9.81 * h * h / 8) / 1.0 * 500 } = {}) {
  const events = [];
  let t = 0;
  const step = (footY) => {
    const ev = tracker.update(t, { ok: true, footY, bodyLen: 500 });
    if (ev) events.push(ev);
    t += 1 / fps;
  };
  for (let i = 0; i < fps; i++) step(900); // standing
  for (const hang of hangs) {
    const peak = lift(hang); // px, with 1 body length = 1 m
    const start = t;
    while (t - start < hang) {
      const s = (t - start) / hang;
      step(900 - 4 * peak * s * (1 - s));
    }
    const c = t;
    while (t - c < contact) step(900 + 10); // the bed sinks a little
  }
  return events;
}

test("JumpTracker counts jumps, measures hang time and keeps the best", () => {
  const tr = new JumpTracker();
  const ev = simulate(tr, [0.6, 0.9, 0.75]);
  const lands = ev.filter((e) => e.type === "land").map((e) => e.jump);
  assert.equal(lands.length, 3);
  assert.equal(tr.count, 3);
  // the feet are timed at 4% of body length, so measured hang is a little under the true one
  for (const [j, hang] of lands.map((j, i) => [j, [0.6, 0.9, 0.75][i]])) assert.ok(j.hang < hang && j.hang > hang - 0.12, `${j.hang} vs ${hang}`);
  assert.equal(tr.best.n, 2);
  assert.deepEqual(lands.map((j) => j.best), [true, true, false]);
  assert.ok(Math.abs(tr.best.height - heightFromHang(tr.best.hang)) < 1e-9);
});

test("JumpTracker ignores small wobbles and cancels a jump when the pose is lost", () => {
  const tr = new JumpTracker();
  // 5% body-length wobble: never "up"
  const ev = simulate(tr, [0.5], { lift: () => 25 });
  assert.equal(ev.filter((e) => e.type === "land").length, 0);
  const tr2 = new JumpTracker();
  let t = 0;
  for (; t < 1; t += 1 / 30) tr2.update(t, { ok: true, footY: 900, bodyLen: 500 });
  for (let i = 0; i < 6; i++, t += 1 / 30) tr2.update(t, { ok: true, footY: 900 - i * 40, bodyLen: 500 });
  assert.equal(tr2.air, true);
  let last = null;
  for (let i = 0; i < 20; i++, t += 1 / 30) last = tr2.update(t, { ok: false }) || last;
  assert.equal(last.type, "cancel");
  assert.equal(tr2.count, 0);
});

test("clipTimings slows the frames in the air", () => {
  const frames = [0, 1, 2, 3, 4].map((i) => ({ t: i / 30 }));
  const ms = clipTimings(frames, { takeoff: 0.06, landing: 0.1 }, 0.25);
  assert.equal(ms[0], 33);
  assert.equal(ms[2], 133);
});

test("lensFor sends the lens addresses to their page and keeps the query", () => {
  assert.equal(lensFor("/offthewall/jump"), "/lens/jump-meter/index.html?brand=offthewall");
  assert.equal(lensFor("/OffTheWall/Jump/", "?app=stashbox"), "/lens/jump-meter/index.html?brand=offthewall&app=stashbox");
  assert.equal(lensFor("/lens/jump-meter/", "?units=m"), "/lens/jump-meter/index.html?units=m");
  assert.equal(lensFor("/stashbox/radio"), null);
});

test("the viewer page forwards the same lens addresses as LENSES", async () => {
  const { readFileSync } = await import("node:fs");
  const { LENSES } = await import("../apps/ar-viewer/src/lens/jump-meter/jump-core.js");
  const html = readFileSync(new URL("../apps/ar-viewer/src/index.html", import.meta.url), "utf8");
  const m = /var L=(\{[^}]*\})/.exec(html);
  assert.ok(m, "lens map in viewer index.html");
  assert.deepEqual(JSON.parse(m[1]), LENSES);
});
