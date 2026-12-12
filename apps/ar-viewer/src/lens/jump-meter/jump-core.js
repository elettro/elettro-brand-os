// Jump Meter: pure helpers (no DOM, so node can test them). The page is jump.js.
//
// How a jump is measured: the phone sees the jumper's feet (MediaPipe pose). "Ground" is about the lowest the feet have been on
// screen in the last few seconds (the trampoline bed). The feet leaving the ground by a share of the jumper's own body
// length starts a jump, coming back ends it. Hang time is that time in the air; height comes from hang time alone
// (h = g·t²/8, the rise of a body thrown up and caught at the same level), so it needs no distance to the jumper or
// camera calibration. Both are estimates and the page says so.

export const G = 9.81;

/** Metres a body rises when it is in the air for `hang` seconds. */
export function heightFromHang(hang) {
  const t = Number(hang);
  return Number.isFinite(t) && t > 0 ? (G * t * t) / 8 : 0;
}

/** 0.79 m -> `2' 7"` (feet and inches, rounded to the inch); units "m" -> `0.79 m`. */
export function formatHeight(metres, units = "ft") {
  const m = Math.max(0, Number(metres) || 0);
  if (units === "m") return `${m.toFixed(2)} m`;
  const inches = Math.round(m / 0.0254);
  return `${Math.floor(inches / 12)}' ${inches % 12}"`;
}

/** 0.8234 -> "0.82s" */
export function formatHang(seconds) {
  return `${Math.max(0, Number(seconds) || 0).toFixed(2)}s`;
}

const vis = (p) => p && (p.visibility === undefined || p.visibility > 0.5);

/**
 * MediaPipe's 33 pose landmarks (x, y in 0..1 of the frame) -> what the tracker needs, in pixels of a w×h frame.
 * footY = the LOWER foot on screen (a jump only counts once both feet are up). ok=false when the feet, hips or
 * shoulders are not seen well enough to measure.
 */
export function poseFeatures(lm, w, h) {
  if (!Array.isArray(lm) || lm.length < 33) return { ok: false };
  const P = (i) => ({ x: lm[i].x * w, y: lm[i].y * h, v: vis(lm[i]) });
  // MediaPipe also guesses landmarks outside the picture; feet must really be in it
  const feet = [27, 28, 29, 30, 31, 32].map(P).filter((p) => p.v && p.y >= 0 && p.y <= h && p.x >= 0 && p.x <= w);
  const sh = [11, 12].map(P).filter((p) => p.v);
  const hip = [23, 24].map(P).filter((p) => p.v);
  if (feet.length < 2 || !sh.length || !hip.length) return { ok: false };
  const avg = (a, k) => a.reduce((s, p) => s + p[k], 0) / a.length;
  const footY = Math.max(...feet.map((p) => p.y));
  const shoulder = { x: avg(sh, "x"), y: avg(sh, "y") };
  const ankle = { x: avg(feet, "x"), y: avg(feet, "y") };
  const bodyLen = Math.hypot(shoulder.x - ankle.x, shoulder.y - ankle.y);
  const nose = P(0);
  const headY = Math.min(nose.v ? nose.y : Infinity, shoulder.y - bodyLen * 0.25);
  return { ok: bodyLen > 20, footY, bodyLen, hipY: avg(hip, "y"), headX: nose.v ? nose.x : shoulder.x, headY, footX: ankle.x };
}

export const DEFAULTS = {
  groundWindow: 2.5, // seconds of foot history that "ground" is taken from
  groundPct: 0.85, // ... as this percentile of the foot heights (y grows downwards)
  up: 0.12, // feet this share of body length above ground = in the air
  low: 0.04, // ... and below this share they are down again (takeoff and landing are timed here)
  minHang: 0.18, // shorter is a step or a wobble, not a jump
  maxHang: 2.6, // longer is a tracking glitch
  lostGrace: 0.35 // pose lost for longer than this in the air cancels the jump
};

/**
 * Feed it one pose per camera frame; it counts jumps and keeps the best.
 *   update(t, features) -> null | { type: "takeoff", t } | { type: "land", jump } | { type: "cancel" }
 * jump = { n, takeoff, landing, hang, height, rise, best } (rise = highest foot lift as a share of body length).
 */
export class JumpTracker {
  constructor(opts = {}) {
    this.o = { ...DEFAULTS, ...opts };
    this.reset();
  }

  reset() {
    this.hist = []; // [t, footY]
    this.len = 0;
    this.air = false;
    this.lowCross = null; // when the feet last went above `low`
    this.prev = null; // [t, rise]
    this.peak = 0;
    this.lastSeen = -Infinity;
    this.count = 0;
    this.best = null;
    this.last = null;
    this.rise = 0;
    this.ground = null;
  }

  /** seconds in the air so far (0 when down) */
  airTime(t) {
    return this.air && this.lowCross !== null ? Math.max(0, t - this.lowCross) : 0;
  }

  update(t, f) {
    const o = this.o;
    if (!f || !f.ok) {
      if (this.air && t - this.lastSeen > o.lostGrace) {
        this.air = false;
        this.lowCross = null;
        this.prev = null;
        return { type: "cancel" };
      }
      return null;
    }
    this.lastSeen = t;
    this.len = this.len ? this.len * 0.9 + f.bodyLen * 0.1 : f.bodyLen;
    this.hist.push([t, f.footY]);
    while (this.hist.length && this.hist[0][0] < t - o.groundWindow) this.hist.shift();
    // While in the air the ground must not follow the feet up, so only frames from before takeoff count.
    const cut = this.air && this.lowCross !== null ? this.lowCross : Infinity;
    // A high percentile, not the max: one jittery frame must not drop the ground (and make every jump look longer).
    const ys = [];
    for (const [ht, y] of this.hist) if (ht <= cut) ys.push(y);
    ys.sort((a, b) => a - b);
    const g = ys.length ? ys[Math.min(ys.length - 1, Math.floor(ys.length * o.groundPct))] : this.ground ?? f.footY;
    this.ground = g;
    const rise = (g - f.footY) / this.len;
    this.rise = rise;
    const prev = this.prev;
    this.prev = [t, rise];
    // time the feet crossed `low`, interpolated between this frame and the last
    const cross = () => (prev && prev[1] !== rise ? prev[0] + ((o.low - prev[1]) / (rise - prev[1])) * (t - prev[0]) : t);

    if (!this.air) {
      if (prev && prev[1] < o.low && rise >= o.low) this.lowCross = cross();
      if (rise < o.low) this.lowCross = null;
      if (rise >= o.up && this.lowCross !== null) {
        this.air = true;
        this.peak = rise;
        return { type: "takeoff", t: this.lowCross };
      }
      return null;
    }
    this.peak = Math.max(this.peak, rise);
    if (rise >= o.low) return null;
    // landed
    const landing = cross();
    const takeoff = this.lowCross;
    this.air = false;
    this.lowCross = null;
    const hang = landing - takeoff;
    if (!(hang >= o.minHang && hang <= o.maxHang)) return { type: "cancel" };
    this.count += 1;
    const jump = { n: this.count, takeoff, landing, hang, height: heightFromHang(hang), rise: this.peak, best: false };
    if (!this.best || hang > this.best.hang) {
      jump.best = true;
      this.best = jump;
    }
    this.last = jump;
    return { type: "land", jump };
  }
}

/**
 * Playback plan for the slow-motion clip: frames [{ t }] (camera time, seconds) and the jump. Before takeoff and after
 * landing play at real speed, the time in the air at `slow` (0.25 = 4x slower). Returns how long each frame stays on
 * screen, in milliseconds.
 */
export function clipTimings(frames, jump, slow = 0.25) {
  return frames.map((f, i) => {
    const next = frames[i + 1];
    const dt = Math.min(0.1, Math.max(0.01, next ? next.t - f.t : 1 / 30));
    const inAir = f.t >= jump.takeoff - 0.05 && f.t <= jump.landing + 0.05;
    return Math.round((dt / (inAir ? slow : 1)) * 1000);
  });
}

/** Lens pages that live on the AR host, by path (the CloudFront rewrite sends every dotless path to the viewer). */
export const LENSES = {
  "/offthewall/jump": "/lens/jump-meter/index.html?brand=offthewall",
  "/lens/jump-meter": "/lens/jump-meter/index.html"
};

/** The lens page a viewer address should open instead, keeping its query (?app=stashbox), or null. */
export function lensFor(pathname, search = "") {
  const p = String(pathname || "").toLowerCase().replace(/\/+$/, "");
  const target = LENSES[p];
  if (!target) return null;
  const q = String(search || "").replace(/^\?/, "");
  return q ? target + (target.includes("?") ? "&" : "?") + q : target;
}
