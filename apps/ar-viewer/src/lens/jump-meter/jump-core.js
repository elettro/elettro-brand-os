// Jump Meter: pure helpers (no DOM, so node can test them). The page is jump.js.
//
// How a jump is measured: the phone sees the jumper's feet (MediaPipe pose). "Ground" is about the lowest the feet have been on
// screen in the last few seconds (the trampoline bed). The feet leaving the ground by a share of the jumper's own body
// length starts a jump, coming back ends it; the exact takeoff and landing are the moments of top foot speed
// (see JumpTracker). Hang time is that time in the air; height comes from hang time alone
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
  groundWindow: 2.5, // seconds of foot history kept (the drawn ground line is a high percentile of it)
  groundPct: 0.85,
  up: 0.12, // a bounce counts once the feet rise this share of body length above the bottom before it (and fall as far)
  minHang: 0.18, // shorter is a step or a wobble, not a jump
  maxHang: 2.6, // longer is a tracking glitch
  lostGrace: 0.35, // pose lost for longer than this in the air cancels the jump
  settle: 0.12, // the bottom after a jump is final once the feet have not gone lower for this long
  maxBodyM: 1.6, // shoulder to ankle of a very tall adult: caps how high a jump of a given on-screen lift can be
  plausible: 2 // a hang-time height over this times the on-screen lift (at maxBodyM) is a tracking glitch
};

/**
 * Several people can be in the picture at a trampoline park. Pick the pose to measure: the one nearest the person
 * measured last (so the reading does not hop to someone else), else the biggest one (nearest the phone).
 * candidates: poseFeatures() results; prev: the last good features or null. Returns an index, or -1.
 */
export function pickPose(candidates, prev) {
  let best = -1, score = Infinity;
  (candidates || []).forEach((f, i) => {
    if (!f || !f.ok) return;
    let s;
    if (prev && prev.ok) s = Math.hypot(f.footX - prev.footX, (f.headY - prev.headY) * 0.5) / prev.bodyLen + Math.abs(Math.log(f.bodyLen / prev.bodyLen));
    else s = -f.bodyLen;
    if (s < score) { score = s; best = i; }
  });
  return best;
}

/**
 * When the feet leave (dir -1) or meet (dir +1) the surface, searching frames i0..i1 of hist ([[t, y]], y down).
 * levelY = the bottom of the bounce on that side, len = body length (px).
 *
 * Trampoline: the feet move fastest exactly when the bed lets go of them (or catches them), and they are still moving
 * fast a couple of frames into the bed, so the edge is the time of top speed, refined between frames.
 * Hard floor: the feet stop dead on contact, so top speed sits a frame inside the flight and would cut the hang
 * short; there the edge is where the feet cross a little above the floor, carried on to the floor at their speed.
 * surface: "bed" | "floor" | "auto" (judge from this edge alone). Returns { t, ratio } or null; ratio (0..1) is how
 * fast the feet still move just inside the contact, against top speed: near 1 on a bed, near 0 on a floor.
 */
export function edgeTime(hist, i0, i1, dir, levelY, len, surface = "auto", low = 0.04) {
  // foot height at frame k, as the middle of it and its neighbours: one jittery frame cannot fake a speed peak,
  // and a real edge stays sharp
  const n = hist.length;
  const y = (k) => {
    if (k <= 0 || k >= n - 1) return hist[Math.max(0, Math.min(n - 1, k))][1];
    const a = hist[k - 1][1], b = hist[k][1], c = hist[k + 1][1];
    return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
  };
  const v = (i) => (y(i + 1) - y(i - 1)) / (hist[i + 1][0] - hist[i - 1][0]);
  const lo = Math.max(1, i0), hi = Math.min(hist.length - 2, i1);
  let bi = -1, bv = 0;
  for (let i = lo; i <= hi; i++) {
    const vi = v(i) * dir;
    if (vi > bv) { bv = vi; bi = i; }
  }
  if (bi < 0) return null;
  const side = dir < 0 ? -1 : 1; // the contact side of the edge: before takeoff, after landing
  // how fast the feet move over the frame interval just inside the contact (1-2 frames past the top-speed frame):
  // a bed is still moving them, a floor has stopped them dead
  const a = bi + side, b2 = bi + 2 * side;
  const inside = a >= 0 && a < n && b2 >= 0 && b2 < n ? Math.abs(y(a) - y(b2)) / Math.abs(hist[a][0] - hist[b2][0]) : 0;
  const ratio = Math.max(0, Math.min(1, inside / bv)); // ~1 bed, ~0 floor
  const bed = surface === "auto" ? ratio > 0.25 : surface === "bed";
  if (bed) {
    let t = hist[bi][0];
    if (bi > 1 && bi < hist.length - 2) {
      const a = v(bi - 1) * dir, c = v(bi + 1) * dir, den = a - 2 * bv + c;
      if (den < 0) {
        const off = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
        t += off * (off < 0 ? t - hist[bi - 1][0] : hist[bi + 1][0] - t);
      }
    }
    return { t, ratio };
  }
  // floor: walk from the top-speed frame towards the contact side until the feet are within `low` of the floor
  const lim = levelY - low * len;
  for (let i = bi; i + side >= 0 && i + side < hist.length; i += side) {
    const [ta, ya] = hist[i], [tb, yb] = hist[i + side];
    if (yb >= lim && ya < lim) {
      const tc = ta + ((lim - ya) / (yb - ya)) * (tb - ta);
      const speed = Math.abs(yb - ya) / Math.abs(tb - ta);
      const extra = speed > 0 ? Math.min((levelY - lim) / speed, 1.5 * Math.abs(tb - ta)) : 0;
      return { t: tc + side * extra, ratio };
    }
  }
  return { t: hist[bi][0], ratio };
}

/**
 * Feed it one pose per camera frame; it counts jumps and keeps the best.
 *   update(t, features) -> null | { type: "takeoff", t } | { type: "land", jump } | { type: "cancel" }
 * jump = { n, takeoff, landing, hang, height, rise, best } (rise = apex above the lower bottom, in body lengths).
 *
 * How a bounce is found, with no fixed "ground": on a trampoline the bed sinks a long way under the feet (often a
 * third of the jumper's body length), so any ground line is either below where the feet leave the bed (hang too long,
 * and fast bounces merged into one) or above it (hang too short). Instead each bounce is bottom -> top -> bottom of
 * the foot track, with the rise and the fall both at least `up` body lengths. Takeoff and landing are the moments
 * the feet move fastest on the way up and on the way down: that is exactly where the bed lets go of the feet and where
 * it catches them (on a hard floor: the push-off and the impact). The landing is reported once the bottom after it
 * has settled, `settle` seconds later.
 */
export class JumpTracker {
  constructor(opts = {}) {
    this.o = { ...DEFAULTS, ...opts };
    this.reset();
  }

  reset() {
    this.hist = []; // [t, footY]
    this.len = 0;
    this.phase = "down"; // down: on the bed / going down to it; up: rising; fall: past the top, coming down
    this.ext = null; // [t, y] lowest point so far (down, fall) or highest (up)
    this.bottom = null; // [t, y] the bottom this bounce started from
    this.apex = null; // [t, y]
    this.takeoffT = null; // provisional takeoff while in the air
    this.lastSeen = -Infinity;
    this.count = 0;
    this.best = null;
    this.last = null;
    this.rise = 0;
    this.ground = null;
    this.ratios = []; // recent edges' bed-or-floor evidence (see edgeTime)
  }

  /** bed or floor, from the last few edges together: one noisy edge must not flip how a jump is timed */
  surface() {
    if (this.ratios.length < 2) return "auto";
    const r = [...this.ratios].sort((a, b) => a - b);
    return r[r.length >> 1] > 0.25 ? "bed" : "floor";
  }

  edge(i0, i1, dir, levelY) {
    const e = edgeTime(this.hist, i0, i1, dir, levelY, this.len, this.surface());
    if (!e) return null;
    this.ratios.push(e.ratio);
    if (this.ratios.length > 6) this.ratios.shift();
    return e.t;
  }

  get air() { return this.phase !== "down"; }

  /** seconds in the air so far (0 when down) */
  airTime(t) {
    return this.air && this.takeoffT !== null ? Math.max(0, t - this.takeoffT) : 0;
  }

  idx(t) { // index of the first frame at or after t
    const h = this.hist;
    let i = 0;
    while (i < h.length && h[i][0] < t) i++;
    return i;
  }

  land(bottom2) {
    const o = this.o, b1 = this.bottom, ap = this.apex;
    const takeoff = this.edge(this.idx(b1[0]), this.idx(ap[0]), -1, b1[1]) ?? this.takeoffT ?? b1[0];
    const landing = this.edge(this.idx(ap[0]), this.idx(bottom2[0]), 1, bottom2[1]) ?? bottom2[0];
    const rise = (Math.min(b1[1], bottom2[1]) - ap[1]) / this.len;
    const hang = landing - takeoff;
    if (!(hang >= o.minHang && hang <= o.maxHang)) return { type: "cancel" };
    // A hang-time height far beyond what the feet were seen to lift is a glitch, not a record. Feet lift more than
    // the body (tucks, and the sinking bed), so only the high side is checked.
    if (heightFromHang(hang) > rise * o.maxBodyM * o.plausible + 0.15) return { type: "cancel", reason: "implausible" };
    this.count += 1;
    const jump = { n: this.count, takeoff, landing, hang, height: heightFromHang(hang), rise, best: false };
    if (!this.best || hang > this.best.hang) {
      jump.best = true;
      this.best = jump;
    }
    this.last = jump;
    return { type: "land", jump };
  }

  update(t, f) {
    const o = this.o;
    if (!f || !f.ok) {
      if (this.air && t - this.lastSeen > o.lostGrace) {
        this.phase = "down";
        this.ext = null;
        this.takeoffT = null;
        return { type: "cancel" };
      }
      return null;
    }
    this.lastSeen = t;
    this.len = this.len ? this.len * 0.9 + f.bodyLen * 0.1 : f.bodyLen;
    const y = f.footY;
    this.hist.push([t, y]);
    while (this.hist.length > 2 && this.hist[0][0] < t - o.groundWindow) this.hist.shift();
    // drawn ground line (display only): a high percentile of recent foot heights
    const ys = this.hist.map((p) => p[1]).sort((a, b) => a - b);
    this.ground = ys[Math.min(ys.length - 1, Math.floor(ys.length * o.groundPct))];
    const h = o.up * this.len;
    if (!this.ext) this.ext = [t, y];

    if (this.phase === "down") {
      if (y > this.ext[1]) this.ext = [t, y]; // going lower: new bottom
      else if (t - this.ext[0] > o.groundWindow) this.ext = [t, y]; // phone moved: forget an old bottom
      this.rise = (this.ext[1] - y) / this.len;
      if (this.ext[1] - y >= h) {
        this.bottom = this.ext;
        this.phase = "up";
        this.ext = [t, y];
        const e = edgeTime(this.hist, this.idx(this.bottom[0]), this.hist.length - 2, -1, this.bottom[1], this.len, this.surface());
        this.takeoffT = e ? e.t : t;
        return { type: "takeoff", t: this.takeoffT };
      }
      return null;
    }
    if (this.phase === "up") {
      if (y <= this.ext[1]) this.ext = [t, y]; // still rising
      this.rise = (this.bottom[1] - y) / this.len;
      if (y - this.ext[1] >= h) {
        this.apex = this.ext;
        this.phase = "fall";
        this.ext = [t, y];
      }
      return null;
    }
    // fall: wait for the bottom, then for it to settle
    this.rise = (this.bottom[1] - y) / this.len;
    if (y > this.ext[1]) { this.ext = [t, y]; return null; }
    if (this.ext[1] - y >= h || t - this.ext[0] >= o.settle) {
      const bottom2 = this.ext;
      const ev = this.land(bottom2);
      this.phase = "down";
      this.takeoffT = null;
      this.ext = bottom2;
      // already bouncing up again past the threshold: the next takeoff is caught on the next frame
      return ev;
    }
    return null;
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
