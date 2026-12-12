import test from "node:test";
import assert from "node:assert/strict";
import { heightFromHang, formatHeight, formatHang, poseFeatures, pickPose, edgeTime, JumpTracker, clipTimings, lensFor } from "../apps/ar-viewer/src/lens/jump-meter/jump-core.js";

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

// A jumper, body length 500 px, 1 body length = 1 m, bed at rest at y = 900. Flights are parabolas; between them the
// feet either sink `bed` px into a trampoline bed (each half a quarter sine whose speed matches the flight speed at
// the edge, as a real bed does) or stand on a hard floor for 0.3 s (bed = 0).
function bounceTrack(hangs, bed) {
  const segs = [];
  let t = 1;
  hangs.forEach((h, i) => {
    segs.push({ k: "fly", s: t, d: h, h });
    t += h;
    const v = (9.81 * h) / 2 * 500, vn = hangs[i + 1] ? (9.81 * hangs[i + 1]) / 2 * 500 : v;
    if (bed) { const d1 = (Math.PI / 2) * bed / v, d2 = (Math.PI / 2) * bed / vn; segs.push({ k: "bed", s: t, d1, d2 }); t += d1 + d2; }
    else { segs.push({ k: "floor", s: t, d: 0.3 }); t += 0.3; }
  });
  const y = (x) => {
    for (const g of segs) {
      if (g.k === "fly" && x >= g.s && x < g.s + g.d) { const u = (x - g.s) / g.d; return 900 - 4 * ((9.81 * g.h * g.h) / 8) * 500 * u * (1 - u); }
      if (g.k === "bed" && x >= g.s && x < g.s + g.d1 + g.d2) { const u = x - g.s; return u < g.d1 ? 900 + bed * Math.sin((Math.PI / 2) * u / g.d1) : 900 + bed * Math.cos((Math.PI / 2) * (u - g.d1) / g.d2); }
    }
    return 900;
  };
  return { y, end: t };
}

function simulate(tracker, hangs, { fps = 30, bed = 0, noise = 0, seed = 11 } = {}) {
  const { y, end } = bounceTrack(hangs, bed);
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
  const events = [];
  for (let t = 0; t < end + 0.8; t += 1 / fps) {
    const ev = tracker.update(t, { ok: true, footY: y(t) + noise * 2 * rnd(), bodyLen: 500 });
    if (ev) events.push(ev);
  }
  return events;
}

const lands = (ev) => ev.filter((e) => e.type === "land").map((e) => e.jump);

test("JumpTracker counts jumps, measures hang time and keeps the best (hard floor)", () => {
  const tr = new JumpTracker();
  const hangs = [0.6, 0.9, 0.75];
  const js = lands(simulate(tr, hangs));
  assert.equal(js.length, 3);
  assert.equal(tr.count, 3);
  js.forEach((j, i) => assert.ok(Math.abs(j.hang - hangs[i]) < hangs[i] * 0.08, `${j.hang} vs ${hangs[i]}`));
  assert.equal(tr.best.n, 2);
  assert.deepEqual(js.map((j) => j.best), [true, true, false]);
  assert.ok(Math.abs(tr.best.height - heightFromHang(tr.best.hang)) < 1e-9);
});

test("JumpTracker keeps fast trampoline bounces apart and times them where the bed lets go", () => {
  // the bed sinks 0.3-0.5 body lengths: the old fixed-ground tracker merged these and read hang 15-35% long
  for (const bed of [150, 250]) {
    const hangs = [0.5, 0.7, 0.9, 0.6, 0.8, 0.55, 0.75];
    const js = lands(simulate(new JumpTracker(), hangs, { bed }));
    assert.equal(js.length, hangs.length, `bed ${bed}`);
    js.forEach((j, i) => assert.ok(Math.abs(j.hang - hangs[i]) < hangs[i] * 0.1, `bed ${bed}: ${j.hang} vs ${hangs[i]}`));
  }
});

test("JumpTracker stays close with jittery feet (5 px) on a bed and on a floor", () => {
  for (const bed of [150, 0]) {
    const hangs = [0.5, 0.7, 0.9, 0.6, 0.8, 0.55, 0.75];
    let errSum = 0, n = 0;
    for (let k = 1; k <= 8; k++) {
      const js = lands(simulate(new JumpTracker(), hangs, { bed, noise: 5, seed: k * 97 }));
      assert.equal(js.length, hangs.length);
      js.forEach((j, i) => { errSum += Math.abs(j.hang - hangs[i]) / hangs[i]; n++; });
    }
    assert.ok(errSum / n < 0.06, `bed ${bed}: mean error ${(100 * errSum / n).toFixed(1)}%`);
  }
});

test("edgeTime finds the takeoff on a floor and on a bed", () => {
  // floor: feet at 900 until t=1, then fly up at 2 m/s (1000 px/s) with gravity
  const fl = [];
  for (let t = 0; t < 1.3; t += 1 / 30) fl.push([t, t < 1 ? 900 : 900 - 1000 * (t - 1) + 0.5 * 4905 * (t - 1) ** 2]);
  const e = edgeTime(fl, 20, fl.length - 2, -1, 900, 500, "auto");
  assert.ok(e.ratio < 0.5 && Math.abs(e.t - 1) < 0.03, JSON.stringify(e));
});

test("pickPose stays on the jumper being measured, else takes the nearest person", () => {
  const a = { ok: true, footX: 200, headY: 100, bodyLen: 300 }, b = { ok: true, footX: 700, headY: 120, bodyLen: 420 };
  assert.equal(pickPose([a, b], null), 1); // biggest = nearest the phone
  assert.equal(pickPose([b, a], { ok: true, footX: 210, headY: 90, bodyLen: 310 }), 1); // the one we had
  assert.equal(pickPose([{ ok: false }, a], null), 1);
  assert.equal(pickPose([], null), -1);
});

test("JumpTracker ignores small wobbles and cancels a jump when the pose is lost", () => {
  const tr = new JumpTracker();
  // 5% body-length wobble: never "up"
  for (let t = 0; t < 3; t += 1 / 30) assert.equal(tr.update(t, { ok: true, footY: 900 - 25 * Math.abs(Math.sin(t * 6)), bodyLen: 500 }), null);
  assert.equal(tr.count, 0);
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
