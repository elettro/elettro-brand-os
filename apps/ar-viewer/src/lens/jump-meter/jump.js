// Jump Meter lens (jump.elettro.com). Phone camera + MediaPipe pose in the browser: live height and hang
// time over the jumper, jump count and best, then one tap turns the best jump into a branded slow-motion clip to share.
// The measuring is in jump-core.js. Nothing is uploaded: the camera, the pose model and the clip all stay on the phone.
import { JumpTracker, poseFeatures, pickPose, formatHeight, formatHang, clipTimings } from "./jump-core.js";

const q = new URLSearchParams(location.search);
const BRANDS = {
  offthewall: {
    name: "OFF THE WALL", tagline: "Jump. Eat. Play!", hashtag: "#OffTheWall", site: "offthewallgamezone.com",
    navy: "#192368", lime: "#86C440", sky: "#009DDC", file: "offthewall-jump"
  },
  elettro: {
    name: "ELETTRO AR", tagline: "Point. Jump. Share.", hashtag: "#ElettroAR", site: "elettro.com/ar",
    navy: "#050a18", lime: "#81ecff", sky: "#ffd21f", file: "elettro-jump"
  }
};
const brand = BRANDS[(q.get("brand") || "").toLowerCase()] || BRANDS.offthewall;
const units = q.get("units") === "m" ? "m" : "ft";
const FONT = '"Titillium Web","Segoe UI",system-ui,sans-serif';
const MEDIAPIPE = { local: "/external/mediapipe", cdn: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.4.0" };
const MODEL_CDN = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task";

const $ = (id) => document.getElementById(id);
if (!CanvasRenderingContext2D.prototype.roundRect) CanvasRenderingContext2D.prototype.roundRect = function (x, y, w, h) { this.rect(x, y, w, h); }; // Safari < 16
const video = $("cam");
const view = $("view");
const ctx = view.getContext("2d");
document.documentElement.style.setProperty("--navy", brand.navy);
document.documentElement.style.setProperty("--lime", brand.lime);
document.documentElement.style.setProperty("--sky", brand.sky);
$("brandName").textContent = brand.name;

let landmarker = null;
let tracker = new JumpTracker();
if (q.has("debug")) window.__jumpTracker = () => tracker; // for tests and tuning
let running = false;
let fileMode = false;
let lastTs = 0; // ms handed to MediaPipe (must only go up)
let loopOffset = 0; // file mode: media time restarts when the video loops; keep our clock going up
let lastMedia = 0;
let lastSeenOk = 0;
let lastF = null; // the jumper being measured (pickPose)
let tagPos = null; // smoothed position of the tag over the jumper
let flash = null;
const debug = q.has("debug") ? document.body.appendChild(Object.assign(document.createElement("pre"), { id: "debug", style: "position:fixed;z-index:40;left:8px;bottom:90px;margin:0;font:12px monospace;background:#000a;color:#fff;padding:4px" })) : null; // { jump, until } the result tag shown after a landing

// ---------- capture: a short ring of recent frames, then every frame of a jump as JPEG ----------
const CAP_LONG = 640;
const PRE = 0.6; // seconds kept before takeoff
const POST = 0.45; // ... and after landing
const MAX_FRAMES = 150;
const ring = []; // [{ canvas, t, f, g }]
let ringIdx = 0;
let active = null; // { frames: [{ blob, t, f, g }], jump, until }
let bestClip = null; // same shape, finished
const scratch = document.createElement("canvas");
const toBlob = (c) => new Promise((res) => c.toBlob(res, "image/jpeg", 0.82));

function capSize() {
  const vw = video.videoWidth, vh = video.videoHeight;
  const s = CAP_LONG / Math.max(vw, vh);
  return [Math.round(vw * s), Math.round(vh * s), s];
}

function capture(t, f) {
  const [w, h, s] = capSize();
  const rec = { t, f: f.ok ? scaleF(f, s) : null, g: tracker.ground == null ? null : tracker.ground * s };
  if (active) {
    if (active.frames.length >= MAX_FRAMES) return;
    if (scratch.width !== w || scratch.height !== h) { scratch.width = w; scratch.height = h; }
    scratch.getContext("2d").drawImage(video, 0, 0, w, h);
    active.frames.push({ ...rec, blob: toBlob(scratch) });
    return;
  }
  const n = Math.ceil(PRE * 62); // enough for a 60 fps camera
  let slot = ring[ringIdx];
  if (!slot) slot = ring[ringIdx] = { canvas: document.createElement("canvas") };
  ringIdx = (ringIdx + 1) % n;
  if (slot.canvas.width !== w || slot.canvas.height !== h) { slot.canvas.width = w; slot.canvas.height = h; }
  slot.canvas.getContext("2d").drawImage(video, 0, 0, w, h);
  Object.assign(slot, rec);
}

function scaleF(f, s) {
  return { ok: true, footY: f.footY * s, footX: f.footX * s, headX: f.headX * s, headY: f.headY * s, bodyLen: f.bodyLen * s };
}

function startActive(takeoff) {
  const pre = ring.filter((r) => r.canvas && r.t >= takeoff - PRE).sort((a, b) => a.t - b.t);
  active = { frames: pre.map((r) => ({ t: r.t, f: r.f, g: r.g, blob: toBlob(r.canvas) })), jump: null, until: Infinity };
}

function finishActive() {
  if (active && active.jump && active.jump.best) bestClip = active;
  active = null;
}

// ---------- pose model ----------
async function loadPose(say) {
  let vision, base;
  try {
    vision = await import(`${MEDIAPIPE.local}/vision_bundle.js`);
    base = MEDIAPIPE.local;
  } catch {
    vision = await import(`${MEDIAPIPE.cdn}/vision_bundle.mjs`);
    base = MEDIAPIPE.cdn;
  }
  say("Loading the body tracker…");
  const fileset = await vision.FilesetResolver.forVisionTasks(`${base}/wasm`);
  let lastErr;
  for (const delegate of ["GPU", "CPU"]) {
    for (const model of [`${MEDIAPIPE.local}/pose_landmarker_lite.task`, MODEL_CDN]) {
      try {
        return await vision.PoseLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: model, delegate },
          runningMode: "VIDEO",
          numPoses: 3, // several jumpers in view: measure the one we were already measuring (pickPose)
          minPoseDetectionConfidence: 0.5,
          minPosePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5
        });
      } catch (e) {
        lastErr = e;
      }
    }
  }
  throw lastErr || new Error("pose model did not load");
}

// ---------- start ----------
async function start(file) {
  const say = (m) => { $("msg").textContent = m; };
  $("start").disabled = true;
  try {
    if (file) {
      fileMode = true;
      video.srcObject = null;
      video.src = URL.createObjectURL(file);
      video.loop = true;
    } else {
      say("Asking for the camera…");
      video.srcObject = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } } // more frames = finer takeoff and landing times
      });
    }
    await video.play();
    if (!landmarker) landmarker = await loadPose(say);
    try { await navigator.wakeLock?.request("screen"); } catch { /* not supported */ }
    $("splash").hidden = true;
    $("hud").hidden = false;
    $("bar").hidden = false;
    running = true;
    lastSeenOk = performance.now();
    schedule();
  } catch (e) {
    console.error(e);
    say(e && e.name === "NotAllowedError" ? "The camera is blocked. Allow it for this site in your browser settings, then try again." : "Could not start: " + (e && e.message ? e.message : e));
    $("start").disabled = false;
  }
}

function schedule() {
  if (!running) return;
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(frame);
  else requestAnimationFrame(() => frame(performance.now(), null));
}

function clock(meta) {
  // the frame's own capture time where the browser gives it, so the slow pose model does not shift the timing
  if (!fileMode) return (meta && (meta.captureTime || meta.presentationTime) || performance.now()) / 1000;
  const m = meta && typeof meta.mediaTime === "number" ? meta.mediaTime : video.currentTime;
  if (m + 0.2 < lastMedia) loopOffset += lastMedia - m + 1 / 30; // looped
  lastMedia = m;
  return m + loopOffset;
}

// ---------- the per-frame loop ----------
function frame(now, meta) {
  if (!running) return;
  schedule();
  if (video.readyState < 2 || !video.videoWidth) return;
  const t = clock(meta);
  fit();
  const vw = video.videoWidth, vh = video.videoHeight;
  const { s, ox, oy } = cover(vw, vh, view.width, view.height);
  ctx.drawImage(video, ox, oy, vw * s, vh * s);

  const ts = Math.max(lastTs + 1, performance.now());
  lastTs = ts;
  let res = null;
  try { res = landmarker.detectForVideo(video, ts); } catch (e) { console.warn(e); }
  const cands = (res && res.landmarks ? res.landmarks : []).map((lm) => poseFeatures(lm, vw, vh));
  const pi = pickPose(cands, lastF);
  const f = pi >= 0 ? cands[pi] : { ok: false };
  if (f.ok) lastF = f;
  else if (performance.now() - lastSeenOk > 3000) lastF = null; // gone for a while: take whoever shows up next
  if (f.ok) lastSeenOk = performance.now();
  $("tip").hidden = performance.now() - lastSeenOk < 1500;

  capture(t, f);
  const ev = tracker.update(t, f);
  if (ev && ev.type === "takeoff") {
    if (active) finishActive();
    startActive(ev.t);
  } else if (ev && ev.type === "cancel") {
    active = null;
  } else if (ev && ev.type === "land") {
    if (active) { active.jump = ev.jump; active.until = ev.jump.landing + POST; }
    flash = { jump: ev.jump, until: t + 2.2 };
    if (debug) console.log("jump", JSON.stringify(ev.jump));
    hud();
  }
  if (active && active.jump && t >= active.until) finishActive();
  overlay(f, t, s, ox, oy);
  if (debug) debug.fps = (debug.fps || 0) + 1;
  if (debug) debug.textContent = `${f.ok ? "pose" : "no pose"} rise ${tracker.rise.toFixed(2)} ${tracker.air ? "AIR" : ""} ${vw}x${vh}`;
}

function fit() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(innerWidth * dpr), h = Math.round(innerHeight * dpr);
  if (view.width !== w || view.height !== h) { view.width = w; view.height = h; }
}

function cover(sw, sh, dw, dh) {
  const s = Math.max(dw / sw, dh / sh);
  return { s, ox: (dw - sw * s) / 2, oy: (dh - sh * s) / 2 };
}

function hud() {
  $("count").textContent = tracker.count;
  const b = tracker.best, l = tracker.last;
  $("best").textContent = b ? formatHeight(b.height, units) : "–";
  $("bestAir").textContent = b ? formatHang(b.hang) + " air" : "";
  $("last").textContent = l ? formatHeight(l.height, units) : "–";
  $("lastAir").textContent = l ? formatHang(l.hang) + " air" : "";
  $("save").disabled = !b;
}

// ---------- live overlay ----------
function pill(c, x, y, lines, { bg = brand.navy, fg = "#fff", accent = brand.lime, size = 1, minTop = 8 } = {}) {
  const pad = 14 * size, lh = [34 * size, 20 * size];
  c.font = `900 ${lh[0]}px ${FONT}`;
  const w0 = c.measureText(lines[0]).width;
  c.font = `700 ${lh[1]}px ${FONT}`;
  const w1 = lines[1] ? c.measureText(lines[1]).width : 0;
  const w = Math.max(w0, w1) + pad * 2, h = lh[0] + (lines[1] ? lh[1] + 4 * size : 0) + pad * 1.4;
  // minTop keeps the tag below the stats at the top when the jumper's head goes up there
  const left = Math.max(8, Math.min(c.canvas.width - w - 8, x - w / 2)), top = Math.max(minTop, y - h);
  c.save();
  c.globalAlpha = 0.92;
  c.fillStyle = bg;
  c.beginPath();
  c.roundRect(left, top, w, h, 14 * size);
  c.fill();
  c.globalAlpha = 1;
  c.fillStyle = accent;
  c.fillRect(left, top, w, 5 * size);
  c.textAlign = "center";
  c.textBaseline = "top";
  c.fillStyle = fg;
  c.font = `900 ${lh[0]}px ${FONT}`;
  c.fillText(lines[0], left + w / 2, top + pad * 0.8);
  if (lines[1]) {
    c.fillStyle = accent;
    c.font = `700 ${lh[1]}px ${FONT}`;
    c.fillText(lines[1], left + w / 2, top + pad * 0.8 + lh[0] + 2 * size);
  }
  c.restore();
}

const HUD_BOTTOM = 96; // CSS px: the Jumps / Best / Last cards end about here

function overlay(f, t, s, ox, oy) {
  const dpr = view.width / innerWidth;
  const X = (x) => ox + x * s, Y = (y) => oy + y * s;
  if (f.ok && tracker.ground != null) {
    const gx = X(f.footX), gy = Y(tracker.ground), L = tracker.len * s;
    // ground ring
    ctx.save();
    ctx.strokeStyle = brand.lime;
    ctx.lineWidth = 4 * dpr;
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    ctx.ellipse(gx, gy, L * 0.32, L * 0.07, 0, 0, Math.PI * 2);
    ctx.stroke();
    // lift meter beside the body
    const mx = gx + L * 0.42, lift = Math.max(0, gy - Y(f.footY));
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = "#fff";
    ctx.fillRect(mx, gy - L * 0.6, 8 * dpr, L * 0.6);
    ctx.globalAlpha = 1;
    ctx.fillStyle = tracker.air ? brand.lime : brand.sky;
    ctx.fillRect(mx, gy - Math.min(lift, L * 0.6), 8 * dpr, Math.min(lift, L * 0.6));
    ctx.restore();
  }
  const tx = f.ok ? X(f.headX) : view.width / 2, ty = f.ok ? Y(f.headY) - 16 * dpr : view.height * 0.3;
  // ease the tag towards the head instead of snapping each frame, so it does not shake with the pose
  tagPos = tagPos ? { x: tagPos.x + (tx - tagPos.x) * 0.35, y: tagPos.y + (ty - tagPos.y) * 0.35 } : { x: tx, y: ty };
  const hx = tagPos.x, hy = tagPos.y;
  if (tracker.air) {
    pill(ctx, hx, hy, [formatHang(tracker.airTime(t)), "IN THE AIR"], { size: dpr, minTop: HUD_BOTTOM * dpr });
  } else if (flash && t < flash.until) {
    const j = flash.jump;
    pill(ctx, hx, hy, [`${formatHeight(j.height, units)} · ${formatHang(j.hang)}`, j.best && tracker.count > 1 ? "NEW BEST!  est." : "est. height · hang time"], { size: dpr, accent: j.best ? brand.lime : brand.sky, minTop: HUD_BOTTOM * dpr });
  } else if (f.ok) {
    pill(ctx, hx, hy, ["Ready", "jump!"], { size: dpr * 0.7, accent: brand.sky, minTop: HUD_BOTTOM * dpr });
  }
}

// ---------- the slow-motion clip ----------
const OUT_W = 720, OUT_H = 1280;

function pickMime() {
  if (!window.MediaRecorder) return null;
  for (const m of ["video/mp4;codecs=avc1.42E01E", "video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return "";
}

async function makeClip() {
  if (!bestClip) return;
  running = false;
  $("hud").hidden = $("bar").hidden = $("tip").hidden = true;
  const panel = $("clip"), canvas = $("clipCanvas"), out = $("clipVideo");
  panel.hidden = false;
  canvas.hidden = false;
  out.hidden = true;
  $("photos").hidden = $("photosHint").hidden = $("share").hidden = $("download").hidden = true;
  $("clipTitle").textContent = "Making your clip…";
  try { await document.fonts.load(`900 40px "Titillium Web"`); } catch { /* fallback font */ }

  const clip = bestClip, jump = clip.jump;
  const blobs = await Promise.all(clip.frames.map((fr) => fr.blob));
  const frames = [];
  for (let i = 0; i < clip.frames.length; i++) {
    if (!blobs[i]) continue;
    try { frames.push({ ...clip.frames[i], img: await createImageBitmap(blobs[i]) }); } catch { /* skip a bad frame */ }
  }
  if (!frames.length) { $("clipTitle").textContent = "That jump didn't record. Try another one."; return; }
  const timings = clipTimings(frames, jump, 0.25);
  const peakLift = Math.max(1, ...frames.map((fr) => (fr.f && fr.g != null ? fr.g - fr.f.footY : 0)));
  const c = canvas.getContext("2d");
  const mime = pickMime();
  let rec = null, chunks = [];
  if (mime !== null && canvas.captureStream) {
    const stream = canvas.captureStream(30);
    try {
      rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 6_000_000 } : { videoBitsPerSecond: 6_000_000 });
      rec.ondataavailable = (e) => e.data && e.data.size && chunks.push(e.data);
      rec.start(250);
    } catch (e) {
      console.warn(e);
      rec = null;
    }
  }

  // play the frames with their timings, redrawing every animation frame so the recorder always gets frames
  const ends = [];
  timings.reduce((acc, ms, i) => (ends[i] = acc + ms), 0);
  const total = ends[ends.length - 1];
  const END_CARD = 1800;
  const t0 = performance.now();
  await new Promise((done) => {
    const tick = () => {
      const el = performance.now() - t0;
      if (el < total) {
        let i = ends.findIndex((e) => e > el);
        if (i < 0) i = frames.length - 1;
        drawClipFrame(c, frames[i], jump, peakLift);
      } else if (el < total + END_CARD) {
        drawEndCard(c, jump, (el - total) / END_CARD);
      } else return done();
      requestAnimationFrame(tick);
    };
    tick();
  });
  frames.forEach((fr) => fr.img.close && fr.img.close());

  if (!rec) {
    $("clipTitle").textContent = "This browser can't record video. Take a screenshot to share it.";
    return;
  }
  await new Promise((r) => { rec.onstop = r; rec.stop(); });
  const type = (rec.mimeType || mime || "video/webm").split(";")[0];
  const blob = new Blob(chunks, { type });
  const ext = type.includes("mp4") ? "mp4" : "webm";
  const file = new File([blob], `${brand.file}.${ext}`, { type });
  const url = URL.createObjectURL(blob);
  canvas.hidden = true;
  out.src = url;
  out.hidden = false;
  out.play().catch(() => {});
  $("clipTitle").textContent = `${formatHeight(jump.height, units)} · ${formatHang(jump.hang)} hang time`;
  const dl = $("download");
  dl.href = url;
  dl.download = file.name;
  const caption = `My best jump at ${titleCase(brand.name)}: ${formatHeight(jump.height, units)} (est.) and ${formatHang(jump.hang)} in the air! ${brand.hashtag}`;
  const canShareFile = !!(navigator.canShare && navigator.canShare({ files: [file] }));
  if (canShareFile) {
    // iOS only offers "Save Video" (camera roll) when the share holds the file alone: adding a
    // title or text turns the sheet into a message share without it. So saving shares the bare
    // file, and the separate Share button carries the caption.
    $("photos").hidden = false;
    $("photosHint").hidden = !isIOS();
    $("photos").onclick = () => navigator.share({ files: [file] }).catch(() => {});
    $("share").hidden = false;
    $("share").onclick = () => navigator.share({ files: [file], text: caption }).catch(() => {});
  } else {
    // No file sharing (most desktop browsers): a plain download is the only way to keep it.
    dl.hidden = false;
  }
}

const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

const titleCase = (s) => s.toLowerCase().replace(/\b\w/g, (m) => m.toUpperCase());

function drawClipFrame(c, fr, jump, peakLift) {
  c.fillStyle = "#000";
  c.fillRect(0, 0, OUT_W, OUT_H);
  const { s, ox, oy } = cover(fr.img.width, fr.img.height, OUT_W, OUT_H);
  c.drawImage(fr.img, ox, oy, fr.img.width * s, fr.img.height * s);
  const inAir = fr.t >= jump.takeoff && fr.t <= jump.landing;
  const air = Math.min(jump.hang, Math.max(0, fr.t - jump.takeoff));
  // top band
  const grad = c.createLinearGradient(0, 0, 0, 200);
  grad.addColorStop(0, "#000a");
  grad.addColorStop(1, "#0000");
  c.fillStyle = grad;
  c.fillRect(0, 0, OUT_W, 200);
  c.fillStyle = brand.lime;
  c.fillRect(0, 0, OUT_W, 10);
  c.textBaseline = "top";
  c.textAlign = "left";
  c.fillStyle = brand.lime;
  c.font = `900 26px ${FONT}`;
  c.fillText(brand.name.split("").join(String.fromCharCode(8202)), 36, 40);
  c.fillStyle = "#fff";
  c.font = `900 44px ${FONT}`;
  c.fillText("JUMP METER", 36, 72);
  if (inAir) {
    c.textAlign = "right";
    c.fillStyle = brand.sky;
    c.font = `900 26px ${FONT}`;
    c.fillText("SLOW-MO", OUT_W - 36, 44);
  }
  // lift meter + ground ring following the jumper
  if (fr.f && fr.g != null) {
    const X = (x) => ox + x * s, Y = (y) => oy + y * s;
    const L = fr.f.bodyLen * s, gx = X(fr.f.footX), gy = Y(fr.g);
    c.save();
    c.strokeStyle = brand.lime;
    c.lineWidth = 5;
    c.beginPath();
    c.ellipse(gx, gy, L * 0.32, L * 0.07, 0, 0, Math.PI * 2);
    c.stroke();
    const lift = Math.max(0, fr.g - fr.f.footY) / peakLift;
    const mh = L * 0.7, mx = Math.min(OUT_W - 40, gx + L * 0.45);
    c.globalAlpha = 0.35;
    c.fillStyle = "#fff";
    c.fillRect(mx, gy - mh, 12, mh);
    c.globalAlpha = 1;
    c.fillStyle = brand.lime;
    c.fillRect(mx, gy - mh * lift, 12, mh * lift);
    c.restore();
    if (inAir) pill(c, X(fr.f.headX), Y(fr.f.headY) - 20, [formatHang(air), "IN THE AIR"], { size: 1.3, minTop: 270 }); // below the stats chips
  }
  // stats chips under the title (the bottom of the frame is where the feet are)
  const chip = (x, label, value, sub) => {
    const w = 300, h = 118, y = 136;
    c.save();
    c.globalAlpha = 0.9;
    c.fillStyle = brand.navy;
    c.beginPath();
    c.roundRect(x, y, w, h, 20);
    c.fill();
    c.restore();
    c.fillStyle = brand.lime;
    c.fillRect(x + 20, y, w - 40, 5);
    c.textAlign = "left";
    c.fillStyle = "#aab6e8";
    c.font = `700 18px ${FONT}`;
    c.fillText(label, x + 20, y + 18);
    c.fillStyle = "#fff";
    c.font = `900 56px ${FONT}`;
    c.fillText(value, x + 20, y + 38);
    c.fillStyle = brand.sky;
    c.font = `700 16px ${FONT}`;
    c.textAlign = "right";
    c.fillText(sub, x + w - 20, y + 20);
  };
  chip(36, "HEIGHT", formatHeight(jump.height, units), "est.");
  chip(OUT_W - 336, "HANG TIME", formatHang(inAir || fr.t > jump.landing ? air : 0), inAir ? "live" : "");
  // footer
  c.fillStyle = "#000a";
  c.fillRect(0, OUT_H - 64, OUT_W, 64);
  c.textAlign = "center";
  c.fillStyle = "#fff";
  c.font = `700 24px ${FONT}`;
  c.fillText(`${brand.tagline}   ${brand.hashtag}`, OUT_W / 2, OUT_H - 46);
}

function drawEndCard(c, jump, p) {
  const g = c.createRadialGradient(OUT_W / 2, 0, 50, OUT_W / 2, OUT_H * 0.4, OUT_H);
  g.addColorStop(0, "#2a3a9a");
  g.addColorStop(0.55, brand.navy);
  g.addColorStop(1, "#0b1238");
  c.fillStyle = g;
  c.fillRect(0, 0, OUT_W, OUT_H);
  c.fillStyle = brand.lime;
  c.fillRect(0, 0, OUT_W, 14);
  const ease = 1 - Math.pow(1 - Math.min(1, p * 2.5), 3);
  c.textAlign = "center";
  c.textBaseline = "top";
  c.fillStyle = brand.lime;
  c.font = `900 30px ${FONT}`;
  c.fillText("MY BEST JUMP", OUT_W / 2, 330);
  c.save();
  c.translate(OUT_W / 2, 400);
  c.scale(0.8 + 0.2 * ease, 0.8 + 0.2 * ease);
  c.globalAlpha = ease;
  c.fillStyle = "#fff";
  c.font = `900 170px ${FONT}`;
  c.fillText(formatHeight(jump.height, units), 0, 0);
  c.restore();
  c.globalAlpha = ease;
  c.fillStyle = brand.sky;
  c.font = `900 54px ${FONT}`;
  c.fillText(`${formatHang(jump.hang)} hang time`, OUT_W / 2, 610);
  c.fillStyle = "#fff";
  c.font = `900 64px ${FONT}`;
  c.fillText(brand.name, OUT_W / 2, 800);
  c.fillStyle = brand.lime;
  c.font = `700 34px ${FONT}`;
  c.fillText(`${brand.tagline}  ${brand.hashtag}`, OUT_W / 2, 880);
  c.fillStyle = "#aab6e8";
  c.font = `700 26px ${FONT}`;
  c.fillText(brand.site, OUT_W / 2, 936);
  c.font = `400 20px ${FONT}`;
  c.fillText("Height and hang time are estimates · Elettro AR", OUT_W / 2, OUT_H - 70);
  c.globalAlpha = 1;
}

// ---------- buttons ----------
$("start").onclick = () => start(null);
$("file").onchange = (e) => e.target.files && e.target.files[0] && start(e.target.files[0]);
$("save").onclick = () => makeClip();
$("reset").onclick = () => {
  tracker.reset();
  lastF = null;
  tagPos = null;
  bestClip = active = null;
  flash = null;
  hud();
};
$("back").onclick = () => {
  $("clip").hidden = true;
  $("hud").hidden = $("bar").hidden = false;
  const v = $("clipVideo");
  v.pause();
  running = true;
  if (video.paused) video.play().catch(() => {});
  schedule();
};
if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
  $("msg").textContent = "This browser can't open the camera here. Open the page in Safari or Chrome.";
}
