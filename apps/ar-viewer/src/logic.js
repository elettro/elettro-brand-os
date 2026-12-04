// Pure helpers for the AR viewer. No DOM, so node can test them.

/** /<brand>/<qrSlug> -> { brand, slug }. slug is "" when the visitor used the bare brand URL (use the main QR). */
export function parsePath(pathname) {
  const parts = String(pathname || "").split("/").filter(Boolean);
  if (!parts.length) return { brand: "", slug: "" };
  return { brand: parts[0].toLowerCase(), slug: (parts[1] || "").toLowerCase() };
}

/**
 * Which brand and QR slug does this address mean? `domains` is /domains.json: { "<host>": { brand, shared? } }.
 *  - a brand-owned host (ar.stashbox.com): the brand comes from the host, the first path part is the QR slug;
 *  - the shared host (ar.elettro.com, shared:true): the first path part is the brand, the second the slug, and the bare address opens the host's own brand;
 *  - unknown host (localhost, a preview address): the plain /<brand>/<slug> form.
 */
export function resolveRoute(hostname, pathname, domains) {
  const parts = String(pathname || "").split("/").filter(Boolean).map((p) => p.toLowerCase());
  const d = domains && domains[String(hostname || "").toLowerCase()];
  // Every known address scans every listed brand (domains._scan, or the host's own "scan" list; "own" turns it off), the address's own brand first.
  const list = d ? (d.scan === "own" ? null : Array.isArray(d.scan) ? d.scan : Array.isArray(domains._scan) ? domains._scan : null) : null;
  const withScan = (r) => (list && list.length ? { ...r, scan: list } : r);
  if (d && !d.shared) return withScan({ brand: d.brand, slug: parts[0] || "" });
  if (parts.length) return withScan({ brand: parts[0], slug: parts[1] || "" });
  if (d && list && list.length) return { brand: d.brand, slug: "", scan: list, all: true }; // the bare shared address opens the whole list
  return { brand: d ? d.brand : "", slug: "" };
}

/**
 * One scanner out of several brands' scanner sets. `parts` is [{ brand, set }] in priority order.
 * Trigger ids and target names get the brand as a prefix so two brands can use the same names; when two triggers
 * share an original target name it is the same cover, and the earlier brand wins.
 */
export function mergeSets(parts) {
  const seen = new Set(), triggers = [];
  for (const { brand, set } of parts) {
    for (const t of (set && set.triggers) || []) {
      if (seen.has(t.target.name)) continue;
      seen.add(t.target.name);
      triggers.push({ ...t, id: brand + "--" + t.id, brand, target: { ...t.target, name: brand + "--" + t.target.name } });
    }
  }
  return { triggers };
}

/** Decide what the visitor sees from the brand manifest. */
export function resolveEntry(brandManifest, slug) {
  if (!brandManifest || brandManifest.enabled === false) return { kind: "inactive" };
  const key = slug || brandManifest.main;
  const entry = key && brandManifest.qrs ? brandManifest.qrs[key] : null;
  if (!entry) return { kind: "unknown" };
  if (entry.mode === "url") return { kind: "redirect", url: entry.url };
  if (entry.mode === "scanner") return { kind: "scanner", manifestUrl: entry.manifest };
  if (entry.mode === "experience") return { kind: "experience", action: entry.action };
  return { kind: "unknown" };
}

/** UV repeat/offset that crop a video to fill a square without stretching (crop mode). */
export function cropUv(videoAspect) {
  const a = videoAspect > 0 ? videoAspect : 1;
  if (a < 1) return { repeat: [1, a], offset: [0, (1 - a) / 2] };
  return { repeat: [1 / a, 1], offset: [(1 - 1 / a) / 2, 0] };
}

/** Plane size and depth for each fit mode, in target units (the full square cover is 1 x 1). */
export function planeFor(fit, videoAspect, scale = 1) {
  const a = videoAspect > 0 ? videoAspect : 1;
  const s = scale > 0 ? scale : 1;
  if (fit === "float") return { width: 1.6 * a * s, height: 1.6 * s, z: 0.02, repeat: [1, 1], offset: [0, 0] };
  if (fit === "fill") return { width: s, height: s, z: 0.01, repeat: [1, 1], offset: [0, 0] };
  return { width: s, height: s, z: 0.01, ...cropUv(a) };
}

export function pickVideo(actions) {
  return (actions || []).find((a) => a.type === "video") || null;
}

/** Link actions become buttons; utm_source=ar is added so Shopify and the Radio can see where the click came from. */
export function linkButtons(actions) {
  return (actions || [])
    .filter((a) => a.type === "link")
    .map((a) => ({ label: a.label, url: withUtm(a.url) }));
}

export function withUtm(url) {
  if (!/^https?:/i.test(String(url))) return url; // tel: and mailto: links stay exactly as written
  try {
    const u = new URL(url);
    if (!u.searchParams.has("utm_source")) u.searchParams.set("utm_source", "ar");
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Published manifests carry absolute addresses on the host that compiled them (https://ar.elettro.com/...). On another AR address
 * (ar.stashbox.com) a phone reuses its open connection for that second host; CloudFront refuses the mismatch and every fetch fails.
 * All AR addresses serve identical content, so a URL on a known AR host is pointed at the address the visitor is on. The 8th Wall
 * engine wants target images as absolute URLs, so the result keeps the origin. `hosts` is the set of AR hostnames from /domains.json.
 */
// The Stashbox Radio clip CDN. A WebGL video texture (the clip playing ON the cover) needs the clip to be readable
// cross-origin, and this CDN does not say it is, so the cover showed only the artwork. The AR CloudFront distribution
// forwards /songs/* to this CDN (docs/ar/AWS-SETUP.md), which makes the same clip same-origin for the viewer.
export const RADIO_CLIP_HOSTS = new Set(["d34ez960394y8w.cloudfront.net"]);

/** A Radio clip address as the same-origin /songs/... path on the AR host, for the on-cover video texture. */
export function sameOriginClip(url, origin, hosts = RADIO_CLIP_HOSTS) {
  try {
    const u = new URL(url);
    return hosts.has(u.hostname.toLowerCase()) && u.pathname.startsWith("/songs/") && /^https:\/\//.test(origin || "") ? origin + u.pathname + u.search : url;
  } catch {
    return url;
  }
}

export function localizeUrls(value, hosts, origin) {
  if (typeof value === "string") {
    if (!/^https?:\/\//i.test(value)) return value;
    try {
      const u = new URL(value);
      return hosts.has(u.hostname.toLowerCase()) ? origin + u.pathname + u.search + u.hash : value;
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) return value.map((v) => localizeUrls(v, hosts, origin));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, localizeUrls(v, hosts, origin)]));
  return value;
}

/**
 * The savings estimate behind the calculator screen. A system of `kwp` kWp makes kwp * yieldPerKwp kWh a year; `selfUse`
 * of that is used in the house instead of fed to the grid, capped by what the house uses at all.
 */
export function savings({ use, kwp, selfUse, yieldPerKwp, pricePerKwh, price }) {
  const made = kwp * yieldPerKwp * selfUse;
  const perYear = Math.min(made, use) * pricePerKwh;
  return { perYear, years: perYear > 0 ? price / perYear : null };
}

/**
 * What the scan counter is told. A trigger from a merged scanner carries its brand and an id prefixed "<brand>--";
 * the counter wants the brand and the id the brand published.
 */
export function eventRef(trigger, routeBrand) {
  const brand = trigger.brand || routeBrand;
  const prefix = trigger.brand ? trigger.brand + "--" : "";
  const id = prefix && String(trigger.id).startsWith(prefix) ? String(trigger.id).slice(prefix.length) : trigger.id;
  return { brand, trigger: id };
}

/** Splits a list into groups of at most `size` (the engine can only watch so many covers at once, so big sets are watched in turns). */
export function chunk(list, size) {
  const n = Math.max(1, Math.floor(size) || 1), out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

export function targetData(triggers) {
  return triggers.map((t) => ({ ...t.target.json, name: t.target.name }));
}

/** A Stashbox Radio song's buttons: Listen (the song on Radio) and Buy (its shop link), both tagged utm_source=ar. */
/**
 * Inside the Stashbox Radio app (the scanner was opened with ?app=stashbox) Listen hands the song to the app's own player
 * through its stashboxradio://song/<key> link instead of opening the Radio web page. Anything without a song key stays as is.
 */
export const APP_SONG_LINK = "stashboxradio://song/";
export const APP_SHOP_LINK = "stashboxradio://shop/";
export function listenUrl(listen, app) {
  if (!listen) return listen;
  if (app === "stashbox") {
    try {
      const key = new URL(listen).searchParams.get("song");
      if (key) return APP_SONG_LINK + encodeURIComponent(key);
    } catch {}
  }
  return withUtm(listen);
}

/** Buy inside the Stashbox app opens the app's own Shop searching for the song's merch (stashboxradio://shop/<key>), not the web store. */
export function buyUrl(song, app) {
  if (app === "stashbox" && song && song.listen) {
    try {
      const key = new URL(song.listen).searchParams.get("song");
      if (key) return APP_SHOP_LINK + encodeURIComponent(key);
    } catch {}
  }
  return withUtm(song && song.buy);
}

/** An app song link that carries on from `seconds` into the song (stashboxradio://song/<key>?t=42.5). Other links stay as they are. */
export function withSongTime(url, seconds) {
  if (!String(url || "").startsWith(APP_SONG_LINK) || !(seconds > 1)) return url;
  return String(url).split("?")[0] + "?t=" + (Math.round(seconds * 10) / 10);
}

export function songButtons(song, app = "") {
  if (!song) return [];
  const out = [];
  if (song.listen) out.push({ label: "Listen", url: listenUrl(song.listen, app) });
  if (song.buy) out.push({ label: "Buy", url: buyUrl(song, app) });
  return out;
}

/** Splits a trigger's actions by what the viewer does with them. Only the first of each AR kind is used. */
export function sortActions(actions, app = "") {
  const list = actions || [];
  const first = (type) => list.find((a) => a.type === type) || null;
  const song = first("song");
  return { video: first("video"), gallery: first("gallery"), model: first("model"), card: first("card"), form: first("form"), calculator: first("calculator"), scratch: first("scratch"), song, links: [...songButtons(song, app), ...linkButtons(list)] };
}

/** Which gallery picture is showing after `elapsedSeconds`. */
export function galleryIndex(count, seconds, elapsedSeconds) {
  if (count <= 1 || !(seconds > 0)) return 0;
  return Math.floor(Math.max(0, elapsedSeconds) / seconds) % count;
}

/**
 * Covers printed in a grid: several can be in view at once, and the one the viewer is aiming at is the one nearest the
 * middle of the screen. `points` are [{ name, x, y }] in screen units (-1..1, 0 is the centre; z > 1 means behind the camera).
 * Returns the name of the nearest one, or "" when none is usable.
 */
export function nearestToCentre(points) {
  let best = "", bestD = Infinity;
  for (const p of points || []) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || (Number.isFinite(p.z) && p.z > 1)) continue;
    const d = p.x * p.x + p.y * p.y;
    if (d < bestD) { bestD = d; best = p.name; }
  }
  return best;
}

/**
 * The "Scanned songs" list kept on the phone: newest first, each song once, at most `max`. `entry` is
 * { key, title, artist, artwork, listen, buy, at }; a malformed entry leaves the list as it was.
 */
export function rememberSong(list, entry, max = 100) {
  const prev = Array.isArray(list) ? list.filter((e) => e && typeof e.key === "string") : [];
  if (!entry || typeof entry.key !== "string" || !entry.key) return prev.slice(0, max);
  return [entry, ...prev.filter((e) => e.key !== entry.key)].slice(0, max);
}

// Takes one song off the scanned playlist (swipe left on it).
export function forgetSong(list, key) {
  const prev = Array.isArray(list) ? list.filter((e) => e && typeof e.key === "string") : [];
  return prev.filter((e) => e.key !== key);
}

// Width of the red trash button a playlist row slides open to show (iPhone Messages style).
export const SWIPE_OPEN_PX = 84;

/**
 * Where a playlist row settles after a sideways drag: "open" (the trash button shows), "closed", or "delete" (a long
 * swipe all the way across deletes at once, like Messages). dx is the drag from where the row started (open rows start
 * at -SWIPE_OPEN_PX).
 */
export function swipeSettle(dx, width, wasOpen = false) {
  const x = (wasOpen ? -SWIPE_OPEN_PX : 0) + dx;
  if (width > 0 && x <= -width * 0.6) return "delete";
  if (x <= -SWIPE_OPEN_PX / 2) return "open";
  return "closed";
}

/**
 * The small "May take a few seconds to scan" hint on the camera screen: shown at most SCAN_HINT_MAX times per phone,
 * never again once its X is tapped. `saved` is what localStorage holds ({ shown, closed }); returns whether to show it
 * now and what to save.
 */
export const SCAN_HINT_MAX = 5;
export function scanHint(saved) {
  let s = {};
  try { s = typeof saved === "string" ? JSON.parse(saved || "{}") || {} : saved || {}; } catch { s = {}; }
  const shown = Math.max(0, Math.floor(Number(s.shown) || 0));
  const closed = s.closed === true;
  if (closed || shown >= SCAN_HINT_MAX) return { show: false, save: { shown, closed } };
  return { show: true, save: { shown: shown + 1, closed } };
}
