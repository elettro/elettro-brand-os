import { parsePath, localizeUrls, resolveRoute, mergeSets, resolveEntry, planeFor, sortActions, galleryIndex, withUtm, targetData, chunk, savings, eventRef, nearestToCentre, rememberSong, forgetSong, swipeSettle, SWIPE_OPEN_PX, scanHint, listenUrl, withSongTime, sameOriginClip, APP_SONG_LINK } from "/viewer/logic.js";
import { renderForm, renderCalculator, renderScratch } from "/viewer/sheet.js";

const $ = (id) => document.getElementById(id);

// On-screen diagnostics are opt-in (?debug=1). Browser extensions and wallet
// injections also trigger window error events; do not show those errors to visitors.
// Real app failures still use the splash error state and 8th Wall runtime error UI.
const CALIBRATE = new URLSearchParams(location.search).has("calibrate");
const DEBUG = new URLSearchParams(location.search).has("debug");
function dbg(text, force = false) {
  // Retain forced diagnostics for remote developer inspection without putting
  // them over the camera or Start button on production visits.
  if (force && !DEBUG) console.warn("[Elettro AR] " + text);
  if (!DEBUG) return;
  let el = $("dbg");
  if (!el) { el = document.createElement("pre"); el.id = "dbg"; el.style.cssText = "position:fixed;left:0;right:0;top:0;z-index:99;margin:0;padding:8px;font:11px ui-monospace,monospace;background:#000c;color:#9f9;white-space:pre-wrap;pointer-events:none;max-height:45vh;overflow:hidden"; document.body.append(el); }
  el.textContent += text + "\n";
}
window.addEventListener("error", (e) => dbg("error: " + e.message, true));
window.addEventListener("unhandledrejection", (e) => dbg("rejected: " + (e.reason && e.reason.message || e.reason), true));
const PIN_DELAY_MS = 1200; // after the cover leaves the frame, wait this long before the video moves to the screen

function say(title, msg, { note = "", brand } = {}) {
  $("title").textContent = title;
  $("msg").textContent = msg;
  $("note").textContent = note;
  if (brand !== undefined) $("brand").textContent = brand;
}

// AR hostnames from /domains.json: a manifest URL on one of them is fetched from the address the visitor is on (see localizeUrls).
let arHosts = new Set();
async function getJson(url) {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const data = await res.json();
  return arHosts.size ? localizeUrls(data, arHosts, location.origin) : data;
}

const xrReady = new Promise((resolve) => (window.XR8 ? resolve() : window.addEventListener("xrloaded", () => resolve())));

function appMode() { return String(new URLSearchParams(location.search).get("app") || "").toLowerCase(); }

async function main() {
  // /domains.json says which brand owns which address (ar.elettro.com is shared; ar.stashbox.com belongs to Stashbox).
  let domains = {};
  try { domains = await getJson("/domains.json"); } catch {}
  arHosts = new Set(Object.keys(domains).filter((k) => !k.startsWith("_")).map((k) => k.toLowerCase()));
  const route = resolveRoute(location.hostname, location.pathname, domains);
  // Inside the Stashbox app the scanner looks for Stashbox covers only: fewer covers to compare, so the first match comes sooner.
  if (appMode() === "stashbox" && route.brand === "stashbox" && !route.all) delete route.scan;
  const { brand, slug, scan, all } = route;
  statsApi = typeof domains._api === "string" ? domains._api.replace(/\/$/, "") : "";
  routeBrand = brand;
  if (!brand) return say("Elettro AR", "Scan an AR code to start.");
  // Other brands' scanner sets, loaded in priority order; one that fails to load is skipped, not fatal.
  const loadScan = async (skipRef) => {
    const refs = (scan || []).filter((r) => r !== skipRef);
    const got = await Promise.allSettled(refs.map(async (ref) => {
      const [b, q = ""] = ref.split("/");
      const entry = resolveEntry(await getJson(`/${b}/manifest.json`), q);
      if (entry.kind !== "scanner") throw new Error(ref + " is not a scanner");
      return { brand: b, set: await getJson(entry.manifestUrl) };
    }));
    got.forEach((g, i) => { if (g.status === "rejected") dbg("scan list skipped " + refs[i] + ": " + g.reason, true); });
    return got.filter((g) => g.status === "fulfilled").map((g) => g.value);
  };
  if (all) { // the bare shared address scans every listed brand at once
    say(brand, "Loading…", { brand });
    const merged = mergeSets(await loadScan());
    if (!merged.triggers.length) return say(brand, "This AR code isn't active.", { brand });
    return prepareScanner(brand, merged);
  }
  say(brand, "Loading…", { brand });

  let manifest;
  try { manifest = await getJson(`/${brand}/manifest.json`); }
  catch { return say(brand, "This AR code isn't active.", { brand }); }

  const entry = resolveEntry(manifest, slug);
  if (entry.kind === "inactive" || entry.kind === "unknown") return say(brand, "This AR code isn't active.", { brand });
  if (entry.kind === "redirect") return location.replace(entry.url);
  if (entry.kind === "experience") return showPlainVideo(brand, entry.action);

  const set = await getJson(entry.manifestUrl);
  if (!scan) return prepareScanner(brand, set);
  // this address's own cover set first, then every other listed brand's
  const own = `${brand}/${slug || manifest.main}`;
  return prepareScanner(brand, mergeSets([{ brand, set }, ...(await loadScan(own))]));
}

function showPlainVideo(brand, action) {
  say(brand, "", { brand });
  const v = document.createElement("video");
  Object.assign(v, { src: action.url, controls: true, playsInline: true, className: "plain" });
  $("splash").append(v);
}

// "Scanned songs": every Stashbox Radio song this phone has scanned, kept only on this phone (localStorage; nothing is sent).
const SCANNED_KEY = "elettro-ar-scanned";
function scannedList() {
  try { const v = JSON.parse(localStorage.getItem(SCANNED_KEY) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
function rememberScan(song, brand) {
  if (!song) return;
  const key = (brand ? brand + "/" : "") + (song.listen || song.id);
  const list = rememberSong(scannedList(), { key, title: song.title || song.name, artist: song.artist || "", artwork: song.artwork, listen: song.listen, buy: song.buy, at: Date.now() });
  try { localStorage.setItem(SCANNED_KEY, JSON.stringify(list)); } catch {}
  showScannedButton();
}
function forgetScan(key) {
  try { localStorage.setItem(SCANNED_KEY, JSON.stringify(forgetSong(scannedList(), key))); } catch {}
  showScannedButton();
}
// Playlist rows work like iPhone Messages: swipe left and a red trash button slides out on the right; tap it to delete.
// A long swipe all the way across deletes at once; a swipe back right or a tap elsewhere closes it. Only one row is open.
// A drag never also opens the song.
let openRow = null;
function swipeToDelete(row, key, onEmpty) {
  const wrap = document.createElement("div"); wrap.className = "swipe-row";
  const del = document.createElement("button"); del.className = "swipe-del"; del.type = "button"; del.setAttribute("aria-label", "Delete from playlist");
  del.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M9 3h6l1 2h4v2H4V5h4l1-2zm-3 6h12l-1 12H7L6 9zm4 2v8h2v-8h-2zm4 0v8h2v-8h-2z"/></svg>';
  row.replaceWith(wrap);
  wrap.append(del, row);
  let x0 = 0, y0 = 0, dx = 0, dy = 0, dragging = false, moved = false, isOpen = false;
  const place = (x, animate) => { row.style.transition = animate ? "" : "none"; row.style.transform = x ? `translateX(${x}px)` : ""; wrap.classList.toggle("open", x < 0); };
  const close = () => { isOpen = false; place(0, true); if (openRow && openRow.close === close) openRow = null; };
  const remove = () => {
    if (openRow && openRow.close === close) openRow = null;
    wrap.style.height = wrap.offsetHeight + "px";
    row.style.transform = "translateX(-110%)";
    requestAnimationFrame(() => { wrap.classList.add("gone"); wrap.style.height = "0px"; });
    setTimeout(() => { wrap.remove(); forgetScan(key); if (!scannedList().length) onEmpty(); }, 260);
  };
  del.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); remove(); });
  row.addEventListener("touchstart", (e) => {
    if (openRow && openRow.close !== close) openRow.close();
    const t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; dx = dy = 0; dragging = true; moved = false;
  }, { passive: true });
  row.addEventListener("touchmove", (e) => {
    if (!dragging) return;
    const t = e.touches[0]; dx = t.clientX - x0; dy = t.clientY - y0;
    if (!moved && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) moved = true;
    if (moved) { e.preventDefault(); place(Math.min(0, (isOpen ? -SWIPE_OPEN_PX : 0) + dx), false); }
  }, { passive: false });
  const end = () => {
    if (!dragging) return; dragging = false;
    if (!moved) return;
    const where = swipeSettle(dx, row.offsetWidth, isOpen);
    if (where === "delete") return remove();
    isOpen = where === "open";
    place(isOpen ? -SWIPE_OPEN_PX : 0, true);
    if (isOpen) openRow = { close }; else if (openRow && openRow.close === close) openRow = null;
  };
  row.addEventListener("touchend", end);
  row.addEventListener("touchcancel", end);
  // A tap on an open row closes it instead of opening the song; a drag never opens it either.
  row.addEventListener("click", (e) => {
    if (moved || isOpen) { e.preventDefault(); e.stopPropagation(); moved = false; if (isOpen) close(); }
  }, true);
}
// "May take a few seconds to scan" under the top buttons: faint, with an X; at most 5 times per phone, never after the X.
const SCAN_HINT_KEY = "elettro-ar-scan-hint";
function showScanHint() {
  const box = $("scanhint"); if (!box) return;
  let saved = null;
  try { saved = localStorage.getItem(SCAN_HINT_KEY); } catch {}
  const { show, save } = scanHint(saved);
  if (!show) return;
  try { localStorage.setItem(SCAN_HINT_KEY, JSON.stringify(save)); } catch {}
  box.hidden = false;
  box.querySelector("button").onclick = () => {
    box.hidden = true;
    try { localStorage.setItem(SCAN_HINT_KEY, JSON.stringify({ ...save, closed: true })); } catch {}
  };
}
const hideScanHint = () => { const box = $("scanhint"); if (box) box.hidden = true; };

function showScannedButton() {
  const b = $("mine"); if (!b) return;
  const n = scannedList().length;
  b.hidden = !n;
  b.textContent = "Playlist · " + n;
}

// Scan counter: one small message when a marker is found or a button on it is tapped. Counts only, nothing about the person.
// ?nostats=1 turns it off (for testing without adding to the numbers).
let statsApi = "", routeBrand = "";
const lastSent = new Map();
function track(trigger, kind) {
  if (!statsApi || QS_NOSTATS || !trigger) return;
  const ref = eventRef(trigger, routeBrand);
  const key = ref.brand + "/" + ref.trigger + "/" + kind, at = Date.now();
  if (at - (lastSent.get(key) || 0) < (kind === "scan" ? 20000 : 3000)) return; // holding on a cover is one scan
  lastSent.set(key, at);
  const body = JSON.stringify({ ...ref, kind });
  try { if (navigator.sendBeacon && navigator.sendBeacon(statsApi + "/event", new Blob([body], { type: "text/plain" }))) return; } catch {}
  try { fetch(statsApi + "/event", { method: "POST", body, mode: "no-cors", keepalive: true }); } catch {}
}

// The engine may only watch a handful of covers at once, so a big set is watched in groups, one after the other, until a cover is found.
// ?rotate=1 (with ?group=N, default 5) watches them in turns instead. Off by default: tested with 23 markers loaded at once, the engine finds every one.
const QS = new URLSearchParams(location.search);
const GROUP_SIZE = Math.max(1, Number(QS.get("group")) || 5);
const ROTATE = QS.get("rotate") === "1"; // off by default: the engine holds every marker at once (tested with 23), grouping is only an option
const QS_NOSTATS = QS.get("nostats") === "1";
// ?app=stashbox: opened from the Stashbox Radio app, so Listen plays the song in the app instead of the Radio web page.
const QS_APP = appMode();
const DWELL_MS = 1500;
const scanGroups = (triggers) => (ROTATE ? chunk(triggers, GROUP_SIZE) : [triggers]);

async function prepareScanner(brand, set) {
  await xrReady;
  const supported = XR8.XrDevice.isDeviceBrowserCompatible({ allowedDevices: XR8.XrConfig.device().MOBILE });
  if (!supported) {
    return say(brand, "Open this page on your phone to scan.", { brand, note: location.href });
  }
  XR8.XrController.configure({ imageTargetData: targetData(scanGroups(set.triggers)[0]) });
  say(brand, "Point your camera at the artwork.", { brand, note: "Your camera stays on your phone. Nothing is recorded. We only count scans." });
  const start = $("start");
  start.hidden = false;
  start.onclick = () => {
    dbg("start tapped");
    unlockSongAudio();
    start.hidden = true; $("splash").hidden = true;
    showScanHint();
    try { startScene(set); dbg("scene added"); } catch (err) { dbg("startScene failed: " + err.message, true); }
  };
}

// One audio player for every song. iOS lets a page play sound only from a player first started by a tap, so the Start
// tap starts it on a moment of silence; after that each scanned song plays with sound on.
const songAudio = Object.assign(document.createElement("audio"), { loop: true, preload: "none" });
songAudio.setAttribute("playsinline", "");
function unlockSongAudio() {
  try {
    if (!songAudio.isConnected) document.body.append(songAudio);
    songAudio.src = silentWav(); songAudio.dataset.src = "";
    const p = songAudio.play(); if (p && p.then) p.then(() => { if (!songAudio.dataset.src) songAudio.pause(); }, () => {});
  } catch {}
}
function silentWav() {
  const n = 800, buf = new ArrayBuffer(44 + n), v = new DataView(buf), w = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  w(0, "RIFF"); v.setUint32(4, 36 + n, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, "data"); v.setUint32(40, n, true);
  for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}
function shuffleList(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

function startScene(set) {
  const byName = new Map(set.triggers.map((t) => [t.target.name, t]));
  const roots = new Map(); // trigger id -> entity that carries the placement nudge
  const experiences = new Map(); // trigger id -> built experience, created on first find so unseen covers cost no bandwidth

  const scene = document.createElement("a-scene");
  scene.setAttribute("xrextras-gesture-detector", "");
  scene.setAttribute("xrextras-loading", "");
  scene.setAttribute("xrextras-runtime-error", "");
  scene.setAttribute("renderer", "colorManagement: true");
  scene.setAttribute("xrweb", "disableWorldTracking: true");
  scene.innerHTML = `<a-camera position="0 4 10"></a-camera>
    <a-entity light="type: ambient; intensity: 0.85; color: #ffffff"></a-entity>
    <a-entity light="type: directional; intensity: 1.2; color: #ffe9c4" position="1 2 3"></a-entity>`;
  for (const t of set.triggers) {
    const holder = document.createElement("xrextras-named-image-target");
    holder.setAttribute("name", t.target.name);
    const root = document.createElement("a-entity");
    holder.append(root);
    scene.append(holder);
    roots.set(t.id, root);
  }
  for (const ev of ["loaded", "realityready", "camerastatuschange", "xrerror"]) scene.addEventListener(ev, (e) => dbg(ev + " " + JSON.stringify(e.detail || {}).slice(0, 120)));
  $("stage").append(scene);

  // One experience at a time. While the cover is in view it sits on the cover (ar). When the cover leaves the frame the
  // same video or gallery carries on as a card on the screen (pinned), so the viewer can lower the phone. Only the X ends it.
  let active = null; // the experience that is up
  let dismissed = null; // target name the viewer just closed; ignored until it leaves the frame
  let pinTimer = null;

  const ICON_ON = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
  const ICON_OFF = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="m16 9 5 6m0-6-5 6"/></svg>';

  // ?calibrate=1: arrows nudge the overlay on the cover you are pointing at; the numbers are what gets saved as that trigger's placement
  const nudges = new Map(set.triggers.map((t) => [t.id, { ...(t.placement || { x: 0, y: 0, s: 1 }) }]));
  const apply = (trigger) => {
    const root = roots.get(trigger.id), n = nudges.get(trigger.id);
    root.object3D.position.set(n.x, n.y, 0);
    root.object3D.scale.set(n.s, n.s, 1);
    const out = $("nval");
    if (out && CALIBRATE) out.textContent = trigger.name + "  x " + n.x.toFixed(3) + "  y " + n.y.toFixed(3) + "  size " + n.s.toFixed(3);
  };
  if (CALIBRATE) {
    const pad = $("nudge"); pad.hidden = false;
    pad.onclick = (e) => {
      const b = e.target.closest("button"); if (!b || !active) return;
      const n = nudges.get(active.trigger.id); const k = b.dataset.k;
      n[k] = Math.round((n[k] + Number(b.dataset.d)) * 1000) / 1000;
      apply(active.trigger);
    };
  }

  const el = (tag, attrs = {}) => { const e = document.createElement(tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };

  // --- parts: each one knows how to start, show on the cover, pin to the screen, and stop ---
  function videoPart(trigger, action, root) {
    const video = Object.assign(document.createElement("video"), { id: `v-${trigger.id}`, src: action.url, loop: action.loop !== false, muted: true, playsInline: true, preload: "auto" });
    video.setAttribute("webkit-playsinline", ""); video.crossOrigin = "anonymous";
    document.body.append(video);
    if (DEBUG) for (const ev of ["loadeddata", "playing", "stalled", "error", "waiting"]) video.addEventListener(ev, () => dbg(trigger.id + " video " + ev + (ev === "error" && video.error ? " code " + video.error.code : "")));
    const plane = el("a-entity", { visible: "false" }); root.append(plane);
    const place = () => {
      const aspect = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 1;
      const p = planeFor(action.fit || "crop", aspect, action.scale || 1);
      plane.setAttribute("geometry", `primitive: plane; width: ${p.width}; height: ${p.height}`);
      plane.setAttribute("material", `shader: flat; src: #${video.id}; repeat: ${p.repeat[0]} ${p.repeat[1]}; offset: ${p.offset[0]} ${p.offset[1]}`);
      plane.object3D.position.set(0, 0, p.z);
    };
    return {
      video,
      start(exp) {
        const go = () => {
          place();
          video.play().then(() => { if (exp.mode === "ar") plane.setAttribute("visible", "true"); }, (err) => {
            dbg("play refused: " + err.message);
            const snd = $("bar").querySelector("button");
            if (snd) { snd.textContent = "Tap to play"; snd.onclick = () => video.play().then(() => { plane.setAttribute("visible", "true"); renderBar(exp); }); }
          });
        };
        // Show the plane only once frames are really playing, so a slow or refused video never leaves a black box.
        if (video.readyState >= 1) go(); else video.addEventListener("loadedmetadata", go, { once: true });
      },
      pin() { plane.setAttribute("visible", "false"); video.classList.add("pinned"); },
      unpin() { video.classList.remove("pinned"); },
      stop() { video.pause(); video.classList.remove("pinned"); plane.setAttribute("visible", "false"); }
    };
  }

  function galleryPart(trigger, action, root) {
    const imgs = action.images.map((src, i) => {
      const im = Object.assign(new Image(), { id: `g-${trigger.id}-${i}`, src, crossOrigin: "anonymous" });
      im.className = "gal"; document.body.append(im); return im;
    });
    const plane = el("a-entity", { visible: "false", geometry: `primitive: plane; width: ${action.scale || 1}; height: ${action.scale || 1}` });
    plane.object3D.position.z = 0.01;
    root.append(plane);
    let t0 = 0, timer = null, shown = -1, pinned = false;
    const tick = () => {
      const i = galleryIndex(imgs.length, action.seconds || 3, (performance.now() - t0) / 1000);
      if (i === shown) return;
      shown = i;
      plane.setAttribute("material", `shader: flat; src: #${imgs[i].id}`);
      imgs.forEach((im, k) => im.classList.toggle("pinned", pinned && k === i));
    };
    return {
      start(exp) { t0 = performance.now(); shown = -1; clearInterval(timer); timer = setInterval(tick, 200); tick(); if (exp.mode === "ar") plane.setAttribute("visible", "true"); },
      pin() { pinned = true; shown = -1; plane.setAttribute("visible", "false"); tick(); },
      unpin() { pinned = false; shown = -1; imgs.forEach((im) => im.classList.remove("pinned")); plane.setAttribute("visible", "true"); tick(); },
      stop() { clearInterval(timer); pinned = false; imgs.forEach((im) => im.classList.remove("pinned")); plane.setAttribute("visible", "false"); }
    };
  }

  // A Stashbox Radio song: its artwork sits on the cover and the song plays muted until Sound on (the same button as a video).
  // When the cover leaves the frame the artwork carries on as a card on the screen, like a gallery picture.
  function songPart(trigger, action, root) {
    const img = Object.assign(new Image(), { id: `s-${trigger.id}`, src: action.artwork, crossOrigin: "anonymous", className: "gal" });
    document.body.append(img);
    const plane = el("a-entity", { visible: "false", geometry: "primitive: plane; width: 1; height: 1", material: `shader: flat; src: #${img.id}` });
    plane.object3D.position.z = 0.01;
    root.append(plane);
    // The song's VEC clips (the videos stashbox.com/radio plays over it), one after another in a shuffled order, muted: the
    // sound is the song itself. The artwork shows until the first clip plays, and stays if none can play.
    const clips = shuffleList(Array.isArray(action.clips) ? action.clips : []);
    // The on-cover texture reads the clip through the AR host (same origin); the on-screen card below plays the original.
    const texClips = clips.map((u) => sameOriginClip(u, location.origin));
    let video = null, ci = 0, failures = 0, on = false;
    if (clips.length) {
      video = Object.assign(document.createElement("video"), { id: `sv-${trigger.id}`, muted: true, playsInline: true, preload: "auto", loop: clips.length === 1 });
      video.setAttribute("webkit-playsinline", ""); video.crossOrigin = "anonymous";
      document.body.append(video);
      const next = () => { if (failures >= clips.length) return; ci = (ci + 1) % clips.length; video.src = texClips[ci]; if (on) video.play().catch(() => {}); };
      video.addEventListener("ended", next);
      video.addEventListener("error", () => { failures++; dbg(trigger.id + " clip failed " + (video.error && video.error.code)); if (failures >= clips.length) showArt(); else next(); });
      video.addEventListener("playing", () => {
        failures = 0;
        const aspect = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 1;
        const p = planeFor("crop", aspect, 1);
        plane.setAttribute("material", `shader: flat; src: #${video.id}; repeat: ${p.repeat[0]} ${p.repeat[1]}; offset: ${p.offset[0]} ${p.offset[1]}`);
      });
      video.src = texClips[0];
    }
    const showArt = () => plane.setAttribute("material", `shader: flat; src: #${img.id}; repeat: 1 1; offset: 0 0`);
    // Off the cover (pinned): a 9:16 card on the screen plays the same clips, cropped to fill it, over the artwork, while the
    // song keeps playing. It is a plain on-screen video (no WebGL texture), so it does not depend on the clip host allowing
    // cross-origin reads. The artwork shows until a clip plays, so the card is never an empty black box.
    const card = el("div", { class: "songcard" });
    if (action.artwork) card.style.backgroundImage = `url(${JSON.stringify(String(action.artwork))})`;
    let cv = null, cardFails = 0;
    if (clips.length) {
      cv = Object.assign(document.createElement("video"), { muted: true, playsInline: true, preload: "auto", className: "plain", loop: clips.length === 1 });
      cv.setAttribute("webkit-playsinline", "");
      const cnext = () => { if (cardFails >= clips.length) return; ci = (ci + 1) % clips.length; cv.src = clips[ci]; cv.play().catch(() => {}); };
      cv.addEventListener("ended", cnext);
      cv.addEventListener("playing", () => { cardFails = 0; cv.classList.add("on"); });
      cv.addEventListener("error", () => { cardFails++; dbg(trigger.id + " card clip failed " + (cv.error && cv.error.code)); cv.classList.remove("on"); cnext(); });
      card.append(cv);
    }
    document.body.append(card);
    return {
      audio: action.audio ? songAudio : null,
      start(exp) {
        on = true;
        if (exp.mode === "ar") plane.setAttribute("visible", "true");
        if (video) video.play().catch((err) => dbg("clip play refused: " + err.message));
        if (!action.audio) return;
        // Sound on from the start. The shared player was unlocked by the Start tap; if the phone still refuses sound,
        // it plays muted and the Sound on button is there.
        if (songAudio.dataset.src !== action.audio) { songAudio.src = action.audio; songAudio.dataset.src = action.audio; }
        songAudio.muted = false;
        renderBar(exp); // the Sound button shows "Mute" now
        songAudio.play().catch((err) => {
          dbg("song play with sound refused: " + err.message);
          songAudio.muted = true;
          songAudio.play().catch(() => {}).finally(() => { if (active === exp) renderBar(exp); });
        });
      },
      pin() {
        plane.setAttribute("visible", "false");
        card.classList.add("pinned");
        if (video) video.pause();
        if (cv) { cardFails = 0; if (!cv.src || cv.src !== clips[ci]) cv.src = clips[ci]; cv.play().catch((err) => dbg("card clip play refused: " + err.message)); }
      },
      unpin() {
        card.classList.remove("pinned");
        if (cv) cv.pause();
        plane.setAttribute("visible", "true");
        if (video && on) video.play().catch(() => {});
      },
      stop() {
        on = false;
        if (video) video.pause();
        card.classList.remove("pinned"); if (cv) cv.pause();
        if (songAudio.dataset.src === action.audio) songAudio.pause();
        img.classList.remove("pinned"); if (video) video.classList.remove("pinned");
        plane.setAttribute("visible", "false");
      }
    };
  }

  // A record built from shapes, floating just above the cover and turning slowly. (Uploaded 3D models come later.)
  // Built-in 3D shapes (no model files yet). Both can be turned, resized and moved by touch, on the cover and after it is pinned.
  const solarPanelParts = (part) => {
    const c = document.createElement("canvas");
    c.width = 384; c.height = 640;
    const g = c.getContext("2d");
    const cols = 6, rows = 10, w = c.width / cols, h = c.height / rows;
    g.fillStyle = "#c9ced6"; g.fillRect(0, 0, c.width, c.height); // the silver gaps between cells
    for (let r = 0; r < rows; r++) for (let q = 0; q < cols; q++) {
      const x = q * w + 2, y = r * h + 2, cw = w - 4, ch = h - 4;
      const gr = g.createLinearGradient(x, y, x + cw, y + ch);
      gr.addColorStop(0, "#12306a"); gr.addColorStop(1, "#071634");
      g.fillStyle = gr; g.fillRect(x, y, cw, ch);
      g.strokeStyle = "rgba(190,200,222,0.55)"; g.lineWidth = 1;
      for (let b = 1; b <= 3; b++) { const bx = x + (cw * b) / 4; g.beginPath(); g.moveTo(bx, y); g.lineTo(bx, y + ch); g.stroke(); }
    }
    const glass = part('<a-plane width="0.68" height="1.08" position="0 0 0.024"></a-plane>');
    glass.setAttribute("material", { src: c.toDataURL("image/png"), metalness: 0.35, roughness: 0.25 }); // object form: a data URL has a ";" in it
    return [part('<a-box width="0.74" height="1.14" depth="0.045" material="color: #aeb4bd; metalness: 0.9; roughness: 0.35"></a-box>'), glass];
  };
  const vinylParts = (part) => [
    part('<a-cylinder radius="0.44" height="0.03" segments-radial="64" material="color: #0b0b0d; metalness: 0.6; roughness: 0.3"></a-cylinder>'),
    ...[0.2, 0.26, 0.32, 0.38].map((r) => part(`<a-ring radius-inner="${r}" radius-outer="${r + 0.006}" segments-theta="64" position="0 0.0165 0" rotation="-90 0 0" material="shader: flat; color: #26262c; side: double"></a-ring>`)),
    part('<a-cylinder radius="0.15" height="0.036" segments-radial="48" material="color: #c8322a; roughness: 0.5"></a-cylinder>'),
    part('<a-ring radius-inner="0.06" radius-outer="0.1" segments-theta="48" position="0 0.0195 0" rotation="-90 0 0" material="shader: flat; color: #ffd21f; side: double"></a-ring>'),
    part('<a-cylinder radius="0.014" height="0.045" material="shader: flat; color: #050507"></a-cylinder>')
  ];

  function modelPart(trigger, action, root) {
    const k = action.scale || 1;
    const panel = action.builtin === "solarpanel";
    const part = (html) => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstChild; };
    const group = el("a-entity", { visible: "false" });
    const spin = el("a-entity");
    if (panel) { spin.append(...solarPanelParts(part)); group.append(spin); }
    else { const face = el("a-entity", { rotation: "90 0 0" }); spin.append(...vinylParts(part)); face.append(spin); group.append(face); }
    root.append(group);

    // What the viewer did with their fingers; the base pose is where the shape sits before they touch it.
    const u = { s: 1, rx: 0, ry: 0, x: 0, y: 0 };
    let pinned = false, touched = false, raf = 0, last = 0, hint = null, hintTimer = 0;
    const RAD = Math.PI / 180, baseTilt = panel ? -8 : -14;
    const place = (now = 0) => {
      const pos = pinned ? [0, 4, 8.7] : [0, 0, 0.3], f = pinned ? 1.6 : 1, sc = (pinned ? k * 0.85 : k) * u.s;
      const sway = panel && !touched ? Math.sin(now / 1400) * 22 : 0; // a gentle turn until they take hold of it
      group.object3D.position.set(pos[0] + u.x * f, pos[1] + u.y * f, pos[2]);
      group.object3D.scale.set(sc, sc, sc);
      group.object3D.rotation.set((baseTilt + u.rx) * RAD, (u.ry + sway + (panel ? 18 : 0)) * RAD, 0);
    };
    const loop = (now) => {
      if (!panel) spin.object3D.rotation.y += ((now - (last || now)) / 1000) * 1.1;
      last = now; place(now); raf = requestAnimationFrame(loop);
    };

    // One finger turns it, two fingers pinch to resize and drag to move, a double tap puts it back.
    const stage = $("stage"), ptrs = new Map();
    let lastTap = 0;
    const centre = () => { let x = 0, y = 0; for (const p of ptrs.values()) { x += p.x; y += p.y; } return { x: x / ptrs.size, y: y / ptrs.size }; };
    const spread = () => { const [a, b] = [...ptrs.values()]; return Math.hypot(a.x - b.x, a.y - b.y) || 1; };
    const down = (e) => {
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try { stage.setPointerCapture(e.pointerId); } catch {}
      if (ptrs.size === 1) { const now = Date.now(); if (now - lastTap < 320) Object.assign(u, { s: 1, rx: 0, ry: 0, x: 0, y: 0 }); lastTap = now; }
    };
    const move = (e) => {
      const p = ptrs.get(e.pointerId); if (!p) return;
      touched = true; hideHint();
      const before = ptrs.size === 2 ? { c: centre(), d: spread() } : null;
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      p.x = e.clientX; p.y = e.clientY;
      if (ptrs.size === 1) { u.ry += dx * 0.45; u.rx = Math.max(-80, Math.min(80, u.rx + dy * 0.45)); }
      else if (ptrs.size === 2) {
        const c = centre(), d = spread(), H = innerHeight, mv = pinned ? 1.25 : 0.8;
        u.s = Math.max(0.25, Math.min(4, u.s * (d / before.d)));
        u.x += ((c.x - before.c.x) / H) * mv; u.y -= ((c.y - before.c.y) / H) * mv;
      }
    };
    const up = (e) => { ptrs.delete(e.pointerId); };
    const hideHint = () => { clearTimeout(hintTimer); if (hint) { hint.remove(); hint = null; } };
    const listen = (on) => { const m = on ? "addEventListener" : "removeEventListener"; stage[m]("pointerdown", down); stage[m]("pointermove", move); stage[m]("pointerup", up); stage[m]("pointercancel", up); };

    return {
      start() {
        group.setAttribute("visible", "true"); cancelAnimationFrame(raf); last = 0; raf = requestAnimationFrame(loop); listen(false); listen(true);
        hideHint(); hint = Object.assign(document.createElement("div"), { className: "hint", textContent: "Drag to turn · pinch to resize · two fingers to move" });
        document.body.append(hint); hintTimer = setTimeout(hideHint, 5000);
      },
      pin() { pinned = true; scene.object3D.add(group.object3D); },
      unpin() { pinned = false; root.object3D.add(group.object3D); },
      stop() {
        group.setAttribute("visible", "false"); cancelAnimationFrame(raf); listen(false); ptrs.clear(); hideHint();
        pinned = false; touched = false; root.object3D.add(group.object3D); Object.assign(u, { s: 1, rx: 0, ry: 0, x: 0, y: 0 });
      }
    };
  }

  const build = (trigger) => {
    const s = sortActions(trigger.actions, QS_APP), root = roots.get(trigger.id);
    const exp = { trigger, s, mode: "ar", parts: [], video: null };
    if (s.video) { const p = videoPart(trigger, s.video, root); exp.parts.push(p); exp.video = p.video; }
    if (s.gallery) exp.parts.push(galleryPart(trigger, s.gallery, root));
    if (s.model) exp.parts.push(modelPart(trigger, s.model, root));
    // A song cover shows its artwork and plays its audio, unless a video was added to it by hand (then the song only gives its buttons).
    if (s.song && !s.video && !s.gallery) { const p = songPart(trigger, s.song, root); exp.parts.push(p); exp.video = p.audio; }
    return exp;
  };

  // --- screen UI: buttons, X, and the card sheet ---
  const renderBar = (exp) => {
    const bar = $("bar");
    bar.replaceChildren();
    for (const b of exp.s.links) {
      const a = document.createElement("a");
      a.className = "btn primary"; a.textContent = b.label; a.href = b.url; if (/^https?:/i.test(b.url)) { a.target = "_blank"; a.rel = "noopener"; }
      // Listen inside the Stashbox app: the app's player carries on from this moment, so this copy stops first (never two playing).
      if (b.url.startsWith(APP_SONG_LINK) && exp.video) {
        a.addEventListener("click", () => { const m = exp.video; a.href = withSongTime(b.url, m.currentTime); m.pause(); m.muted = true; });
      }
      bar.append(a);
    }
    const video = exp.video;
    if (video) {
      const snd = document.createElement("button");
      snd.className = "btn ghost";
      const label = () => { snd.innerHTML = (video.muted ? ICON_OFF : ICON_ON) + "<span>" + (video.muted ? "Sound on" : "Mute") + "</span>"; };
      snd.onclick = () => { video.muted = !video.muted; if (video.paused) video.play().catch(() => {}); label(); };
      label();
      bar.append(snd);
    }
    bar.hidden = !bar.children.length || !!(exp.s.card || exp.s.form || exp.s.calculator || exp.s.scratch);
    $("close").hidden = false;
  };

  const renderSheet = (exp) => {
    const sheet = $("sheet");
    const card = exp.s.card;
    if (!card && exp.s.form) { renderForm(sheet, exp.s.form); return; }
    if (!card && exp.s.calculator) { renderCalculator(sheet, exp.s.calculator, savings); return; }
    if (!card && exp.s.scratch) { renderScratch(sheet, exp.s.scratch); return; }
    if (!card) { sheet.classList.remove("open"); return; }
    sheet.style.removeProperty("--accent");
    sheet.replaceChildren();
    const h = el("h2"); h.textContent = card.title; sheet.append(h);
    if (card.subtitle) { const p = el("p", { class: "sub" }); p.textContent = card.subtitle; sheet.append(p); }
    for (const it of card.items) {
      const a = el("a", { class: "item " + it.kind, href: withUtm(it.url), ...(/^https?:/i.test(it.url) ? { target: "_blank", rel: "noopener" } : {}) });
      if (it.kind === "product") {
        const th = el("span", { class: "thumb" }); if (it.image) th.style.backgroundImage = `url(${it.image})`;
        const tx = el("span", { class: "txt" }); const nm = el("b"); nm.textContent = it.label; tx.append(nm);
        if (it.price) { const pr = el("small"); pr.textContent = it.price; tx.append(pr); }
        const go = el("span", { class: "go" }); go.textContent = it.cta || "Buy now";
        a.append(th, tx, go);
      } else {
        const tx = el("span", { class: "txt" }); const nm = el("b"); nm.textContent = it.label; tx.append(nm);
        const go = el("span", { class: "arrow" }); go.textContent = "→";
        a.append(tx, go);
      }
      sheet.append(a);
    }
    sheet.classList.add("open");
  };

  const stop = (exp, { keepUi = false } = {}) => {
    for (const p of exp.parts) p.stop();
    exp.mode = "ar";
    if (!keepUi) { $("bar").hidden = true; $("close").hidden = true; $("sheet").classList.remove("open"); }
  };
  $("close").onclick = () => {
    if (scannedOpen) return hideScanned();
    if (!active) return;
    clearTimeout(pinTimer);
    dismissed = active.trigger.target.name;
    stop(active); active = null;
  };

  // Watch the covers in groups while nothing is in view; stay on the group that has a cover in view.
  const groups = scanGroups(set.triggers), inView = new Set();
  if (groups.length > 1) {
    let gi = 0;
    dbg("scanning " + set.triggers.length + " covers in " + groups.length + " groups of up to " + GROUP_SIZE);
    setInterval(() => {
      if (inView.size) return;
      gi = (gi + 1) % groups.length;
      XR8.XrController.configure({ imageTargetData: targetData(groups[gi]) });
    }, DWELL_MS);
  }

  // Covers in a grid: only one plays at a time, the one nearest the middle of the screen. A cover that comes into view
  // while another is playing takes over only once it is the nearest to the middle twice in a row (no flicker between neighbours).
  const SWITCH_CHECK_MS = 300;
  let challenger = "", challengerHits = 0;
  const screenPoint = (name) => {
    const t = byName.get(name), root = t && roots.get(t.id), cam = scene.camera;
    if (!root || !cam || !window.AFRAME) return null;
    const p = root.object3D.getWorldPosition(new AFRAME.THREE.Vector3()).project(cam);
    return { name, x: p.x, y: p.y, z: p.z };
  };
  setInterval(() => {
    if (!active || inView.size < 2) { challenger = ""; challengerHits = 0; return; }
    const best = nearestToCentre([...inView].filter((n) => n !== dismissed).map(screenPoint));
    if (!best || best === active.trigger.target.name) { challenger = ""; challengerHits = 0; return; }
    challengerHits = best === challenger ? challengerHits + 1 : 1;
    challenger = best;
    if (challengerHits >= 2) { challenger = ""; challengerHits = 0; activate(byName.get(best)); }
  }, SWITCH_CHECK_MS);

  scene.addEventListener("xrimagefound", (e) => {
    inView.add(e.detail.name);
    const trigger = byName.get(e.detail.name);
    if (!trigger || dismissed === trigger.target.name) return;
    // Another cover is playing and still in view: the centre check above decides whether this one takes over.
    if (active && active.trigger !== trigger && inView.has(active.trigger.target.name)) return;
    activate(trigger);
  });

  function activate(trigger) {
    hideScanHint(); // found one: the hint has done its job for this visit
    track(trigger, "scan");
    hideScanned();
    clearTimeout(pinTimer);
    if (active && active.trigger !== trigger) stop(active, { keepUi: true });
    let exp = experiences.get(trigger.id);
    if (!exp) { exp = build(trigger); experiences.set(trigger.id, exp); }
    active = exp;
    if (exp.mode === "pinned") for (const p of exp.parts) p.unpin();
    exp.mode = "ar";
    apply(trigger);
    renderBar(exp);
    renderSheet(exp);
    for (const p of exp.parts) p.start(exp);
    if (exp.s.song) rememberScan(exp.s.song, trigger.brand || routeBrand);
  }

  // The Scanned button opens the list in the sheet; each song keeps its Listen (and Buy) link.
  let scannedOpen = false;
  const hideScanned = () => { if (scannedOpen) { scannedOpen = false; $("sheet").classList.remove("open"); $("close").hidden = !active; } };
  showScannedButton();
  $("mine").onclick = () => {
    if (scannedOpen) return hideScanned();
    if (active) { clearTimeout(pinTimer); stop(active); active = null; }
    const sheet = $("sheet");
    sheet.style.removeProperty("--accent");
    sheet.replaceChildren();
    const h = el("h2"); h.textContent = "My scanned playlist"; sheet.append(h);
    const sub = el("p", { class: "sub" }); sub.textContent = (QS_APP === "stashbox" ? "Tap a song to play it in the app." : "Tap a song to play it on Stashbox Radio.") + " Swipe a song left to delete it. Saved on this phone only."; sheet.append(sub);
    for (const it of scannedList()) {
      const url = it.listen ? listenUrl(it.listen, QS_APP) : withUtm(it.buy || "#");
      const a = el("a", { class: "item product", href: url, ...(/^https?:/i.test(url) ? { target: "_blank", rel: "noopener" } : {}) });
      const th = el("span", { class: "thumb" }); if (it.artwork) th.style.backgroundImage = `url(${JSON.stringify(String(it.artwork))})`;
      const tx = el("span", { class: "txt" }); const nm = el("b"); nm.textContent = it.title || "Song"; tx.append(nm);
      if (it.artist) { const ar = el("small"); ar.textContent = it.artist; tx.append(ar); }
      const go = el("span", { class: "go" }); go.textContent = it.listen ? "Play" : "Buy";
      a.append(th, tx, go);
      sheet.append(a);
      swipeToDelete(a, it.key, hideScanned);
    }
    sheet.classList.add("open");
    scannedOpen = true;
    $("close").hidden = false;
  };

  document.addEventListener("click", (e) => {
    const link = e.target && e.target.closest && e.target.closest("#bar a, #sheet a");
    if (link && active) track(active.trigger, "tap");
  });

  scene.addEventListener("xrimagelost", (e) => {
    inView.delete(e.detail.name);
    if (dismissed === e.detail.name) dismissed = null;
    if (!active || active.trigger.target.name !== e.detail.name) return;
    clearTimeout(pinTimer);
    pinTimer = setTimeout(() => { if (!active) return; active.mode = "pinned"; for (const p of active.parts) p.pin(); }, PIN_DELAY_MS);
  });
}

main().catch((err) => { console.error(err); say("Something went wrong", "Please reload this page.", { note: String(err.message || err) }); });
