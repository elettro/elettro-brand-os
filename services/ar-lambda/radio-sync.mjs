/**
 * Stashbox Radio -> AR markers. Reads the Radio's public song list (read only: AR never writes to Radio) and keeps one
 * scannable cover per visible song in step with it:
 *   - a new song gets a marker made from its artwork, a "song" action (the song's VEC video clips, else its artwork, on the
 *     cover, the song with sound, Listen and Buy buttons) and a rule joining the two;
 *   - a song whose artwork changed (Radio gives the new file a new address) gets its marker rebuilt, keeping its
 *     placement nudge and any action added by hand in Elettro OS;
 *   - a song that is hidden or removed loses its marker;
 *   - all markers go in the scan set "radio" (newest song first), the newest few also in "radio-new", and a QR code
 *     "radio" opens the full scanner. Both sets are republished whenever something changed.
 *
 * Building a marker downloads the artwork and compiles it (sharp), about a second each, so a run stops starting new
 * markers when its time budget is spent and reports how many are left; the next run carries on.
 */
import { createHash } from "node:crypto";
import * as v from "./validate.mjs";
import { HttpError, newId } from "./validate.mjs";

// The same song list the Publishing Engine's song posts read (intelligence/brands/stashbox/planner.json, radioSongsUrl).
export const DEFAULT_RADIO_SONGS_URL = "https://fmexmp5o52.execute-api.us-east-1.amazonaws.com/default/stashbox-radio-api-dev/radio/songs";
export const LISTEN_BASE = "https://stashbox.com/radio/";
// The Radio's VEC visuals (the video clips stashbox.com/radio plays over each song): recipe, the song's own clips, visual folders.
export const DEFAULT_VEC_API = "https://je3zud66nb.execute-api.us-east-1.amazonaws.com/prod-v2";
export const MAX_CLIPS = 12;
export const RADIO_SET = { slug: "radio", name: "Stashbox Radio" };
export const FEATURED_SET = { slug: "radio-new", name: "Stashbox Radio: newest songs", size: 10 };
export const RADIO_QR = { slug: "radio", name: "Stashbox Radio scanner" };
const MAX_ARTWORK_BYTES = v.LIMITS.imageBytes;
// Radio keeps a 320 kbps MP3 next to each WAV master (the app and stashbox.com/radio play it). The WAV is ~50 MB and
// 1.4 Mbps, so on a phone the song started seconds after the scan; the MP3 starts in well under a second.
export const RADIO_STREAM_HOSTS = ["d1ufj7xan6uxy0.cloudfront.net"];

/** Where the song's MP3 may be: the catalog's own stream address first, then `<master>.stream320.mp3` on the master's host and the stream CDN. */
export function streamCandidates(song) {
  const out = [];
  if (isHttps(song.streamUrl)) out.push(song.streamUrl.trim());
  let u;
  try { u = new URL(song.audioUrl); } catch { return out; }
  if (!/\.wav$/i.test(u.pathname)) return out;
  const path = u.pathname.replace(/\.wav$/i, ".stream320.mp3");
  for (const host of [u.host, ...RADIO_STREAM_HOSTS]) {
    const c = `https://${host}${path}`;
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

const clip = (s, n) => {
  const t = String(s ?? "").trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
};
const isHttps = (u) => typeof u === "string" && /^https:\/\//i.test(u.trim());
const keySafe = (s) => String(s).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "song";

/** The songs AR follows: visible, with a song key and an https artwork address. Newest first. */
export function radioSongs(catalog) {
  const list = Array.isArray(catalog) ? catalog : Array.isArray(catalog?.songs) ? catalog.songs : [];
  const seen = new Set();
  const out = [];
  for (const s of list) {
    if (!s || typeof s !== "object") continue;
    const songKey = typeof s.song_key === "string" ? s.song_key.trim() : "";
    if (!songKey || seen.has(songKey)) continue;
    if (s.public_visibility && s.public_visibility !== "visible") continue;
    const artworkUrl = [s.resolved_artwork_url, s.song_artwork_url].find(isHttps);
    if (!artworkUrl) continue;
    seen.add(songKey);
    out.push({
      songKey,
      title: clip(s.display_title || s.song_name || songKey, 120),
      artist: clip(s.artist || "", 120),
      artworkUrl: artworkUrl.trim(),
      audioUrl: isHttps(s.audio_url) ? s.audio_url.trim() : undefined,
      streamUrl: isHttps(s.audio_stream_url) && (!s.audio_transcode_status || String(s.audio_transcode_status).toLowerCase() === "ready") ? s.audio_stream_url.trim() : undefined,
      buyUrl: isHttps(s.shop_url) ? s.shop_url.trim() : undefined,
      createdAt: typeof s.created_at === "string" ? s.created_at : ""
    });
  }
  return out.sort((a, b) => (b.createdAt > a.createdAt ? 1 : b.createdAt < a.createdAt ? -1 : a.songKey.localeCompare(b.songKey)));
}

export const listenUrl = (songKey) => `${LISTEN_BASE}?song=${encodeURIComponent(songKey)}`;

/** The "song" action for one song (validated like any action). */
export function songAction(song, artworkKey) {
  return v.action({
    type: "song",
    name: clip(song.artist ? `${song.title} · ${song.artist}` : song.title, v.LIMITS.nameChars),
    songKey: song.songKey,
    title: song.title,
    artist: song.artist,
    artworkKey,
    audioUrl: song.audioUrl,
    clips: song.clips && song.clips.length ? song.clips : undefined,
    listenUrl: listenUrl(song.songKey),
    buyUrl: song.buyUrl
  });
}

const sameAction = (a, b) => ["name", "title", "artist", "artworkKey", "audioUrl", "listenUrl", "buyUrl"].every((k) => (a?.[k] ?? "") === (b?.[k] ?? ""))
  && JSON.stringify(a?.clips || []) === JSON.stringify(b?.clips || []);

const unwrapBody = (d) => {
  if (typeof d?.body === "string") { try { return unwrapBody(JSON.parse(d.body)); } catch { return d; } }
  return d;
};
const rowsOf = (d, names) => {
  d = unwrapBody(d);
  if (Array.isArray(d)) return d;
  for (const n of names) if (Array.isArray(d?.[n])) return d[n];
  return [];
};
const idSet = (x) => new Set((Array.isArray(x) ? x : []).map((v) => String(v ?? "").trim()).filter(Boolean));

/** A VEC asset as a playable clip address, or null (images, hidden or deleted assets, non-https addresses). */
export function vecClip(a) {
  if (!a || typeof a !== "object") return null;
  const kind = String(a.asset_type || a.type || a.media_type || a.content_type || "").toLowerCase();
  if (!(kind === "clip" || kind === "video" || kind.startsWith("video/"))) return null;
  const status = String(a.status || "").toLowerCase();
  if (["hidden", "deleted", "archived", "inactive"].includes(status) || a.hidden === true || a.deleted === true) return null;
  const url = String(a.public_url || a.url || a.asset_url || a.src || a.file_url || "").trim();
  if (!isHttps(url) || url.length > 1000) return null;
  return { id: String(a.id || a.asset_id || url), url };
}

/** The recipe's include and exclude lists (same rules as the Radio's VEC player). */
export function pickClips(list, part = {}) {
  const active = idSet(part.active_clip_ids || part.activeClipIds), excluded = idSet(part.excluded_clip_ids || part.excludedClipIds);
  return list.filter((c) => !excluded.has(c.id) && !excluded.has(c.url) && (!active.size || active.has(c.id) || active.has(c.url)));
}

/** JPEG or PNG from the first bytes, whatever the server called it. */
export function imageType(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { contentType: "image/png", ext: "png" };
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { contentType: "image/jpeg", ext: "jpg" };
  return null;
}

/**
 * @param deps.load(brand)            the brand's AR document (app.mjs `load`)
 * @param deps.publishSet(brand, id)  publish one set (app.mjs)
 * @param deps.republishIndex(brand)  rewrite the brand manifest (app.mjs)
 */
export function createRadioSync({ store, files, compile, load, publishSet, republishIndex, now, fetchImpl = fetch, catalogUrl = DEFAULT_RADIO_SONGS_URL, vecApi = DEFAULT_VEC_API, clock = () => Date.now() }) {
  async function getJson(url) {
    const res = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return unwrapBody(await res.json());
  }

  /**
   * The VEC video clips for one song, as the Radio's player builds them: the recipe's visual folders, the song's own clips and
   * clips borrowed from other songs, each filtered by the recipe. Returns null when the Radio could not be read (keep what we have).
   */
  async function songClips(songKey, folderCache) {
    if (!vecApi) return [];
    try {
      const body = await getJson(`${vecApi}/radio/vec/recipe?song_key=${encodeURIComponent(songKey)}`);
      const r = body.recipe || body.vec_recipe || body.data?.recipe || {};
      if (String(r.visual_mode || r.visualMode || "").toLowerCase() === "artwork_only") return [];
      const own = async (key) => rowsOf(await getJson(`${vecApi}/radio/vec/song-assets?song_key=${encodeURIComponent(key)}`), ["assets", "items", "data"]).map(vecClip).filter(Boolean);
      const folder = (id) => {
        if (!folderCache.has(id)) folderCache.set(id, getJson(`${vecApi}/radio/visuals/folders/${encodeURIComponent(id)}/assets`).then((b) => rowsOf(b, ["assets", "items", "data"]).map(vecClip).filter(Boolean)));
        return folderCache.get(id);
      };
      const folders = (Array.isArray(r.folders) ? r.folders : []).filter((f) => f && f.enabled !== false && String(f.status || "").toLowerCase() !== "hidden");
      const borrowedList = [r.borrowed_song_assets, r.borrowed_sources, r.borrowed_songs].find(Array.isArray) || [];
      const parts = await Promise.all([
        own(songKey).then((l) => pickClips(l, r.song_assets || r.songAssets || {})),
        ...folders.map((f) => { const id = String(f.folder_id || f.visual_folder_id || f.id || ""); return id ? folder(id).then((l) => pickClips(l, f)) : []; }),
        ...borrowedList.filter((x) => x && x.enabled !== false).map((x) => { const k = String(x.song_key || x.source_song_key || x.key || ""); return k ? own(k).then((l) => pickClips(l, x)) : []; })
      ]);
      const seen = new Set(), out = [];
      for (const c of parts.flat()) { if (!seen.has(c.url)) { seen.add(c.url); out.push(c.url); } }
      return out.slice(0, MAX_CLIPS);
    } catch {
      return null;
    }
  }

  async function fetchCatalog(url) {
    const res = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new HttpError(502, `the Radio song list answered ${res.status}`);
    return res.json();
  }

  /** The first stream candidate that answers 200 (HEAD), else null. */
  async function songStream(song) {
    for (const url of streamCandidates(song)) {
      try {
        const res = await fetchImpl(url, { method: "HEAD", signal: AbortSignal.timeout(5000) });
        if (res.ok) return url;
      } catch {}
    }
    return null;
  }

  async function download(url) {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`artwork download answered ${res.status}`);
    const len = Number(res.headers?.get?.("content-length") || 0);
    if (len > MAX_ARTWORK_BYTES) throw new Error("artwork is larger than 15 MB");
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_ARTWORK_BYTES) throw new Error("artwork is larger than 15 MB");
    const type = imageType(buf);
    if (!type) throw new Error("artwork is not a JPEG or PNG");
    return { buf, ...type };
  }

  // Marker files + trigger for one song. Keeps the trigger's id, placement and status when it is a rebuild.
  async function buildMarker(brand, song, existing) {
    const { buf, contentType, ext } = await download(song.artworkUrl);
    const hash = createHash("sha1").update(buf).digest("hex").slice(0, 10);
    const base = keySafe(song.songKey);
    const imageKey = `${brand}/radio/${base}/${hash}.${ext}`;
    await files.putBuffer(imageKey, buf, contentType);
    const targetName = `radio-${base.slice(0, 40)}-${hash.slice(0, 6)}`;
    const result = await compile({ buffer: buf, name: targetName });
    const tbase = `${brand}/targets/${targetName}`;
    await Promise.all([
      files.putBuffer(`${tbase}_luminance.jpg`, result.files.luminance, "image/jpeg"),
      files.putBuffer(`${tbase}_thumbnail.jpg`, result.files.thumbnail, "image/jpeg"),
      files.putBuffer(`${tbase}_cropped.jpg`, result.files.cropped, "image/jpeg")
    ]);
    const stamp = now().toISOString();
    const id = existing?.id || newId();
    const actionId = existing?.source?.actionId || newId();
    const trigger = {
      ...(existing || {}),
      ...v.trigger({
        name: clip(song.artist ? `${song.title} · ${song.artist}` : song.title, v.LIMITS.nameChars),
        status: existing?.status || "draft",
        imageKey,
        placement: existing?.placement,
        target: { name: targetName, luminanceKey: `${tbase}_luminance.jpg`, json: result.json }
      }),
      id,
      source: { kind: "radio", songKey: song.songKey, artworkUrl: song.artworkUrl, actionId },
      createdAt: existing?.createdAt || stamp,
      updatedAt: stamp
    };
    await store.put(brand, `TRIGGER#${id}`, trigger);
    return trigger;
  }

  async function upsertSet(brand, d, def, triggerIds, extra = {}) {
    const found = d.sets.find((s) => s.slug === def.slug);
    const stamp = now().toISOString();
    if (found) {
      const same = found.triggerIds.length === triggerIds.length && found.triggerIds.every((t, i) => t === triggerIds[i]);
      if (same) return { set: found, changed: false };
      const set = { ...found, triggerIds, managed: "radio", updatedAt: stamp };
      await store.put(brand, `SET#${found.id}`, set);
      return { set, changed: true };
    }
    if (d.items.some((i) => i.SK === `SLUG#sets#${def.slug}`)) throw new HttpError(409, `the set address "${def.slug}" was used before and can't be reused`);
    const id = newId();
    const set = { id, ...v.set({ name: def.name, slug: def.slug, triggerIds }), managed: "radio", ...extra, createdAt: stamp, updatedAt: stamp };
    await store.put(brand, `SLUG#sets#${def.slug}`, { id, slug: def.slug });
    await store.put(brand, `SET#${id}`, set);
    return { set, changed: true };
  }

  /**
   * One pass. `budgetMs`: stop starting new markers after this long (default 40 s). `featured`: how many newest songs go in
   * the "radio-new" set. Returns counts and plain-word problems; nothing is half-written when a single song fails.
   */
  async function sync(brand, { budgetMs = 40000, featured = FEATURED_SET.size, url } = {}) {
    const started = clock();
    let d = await load(brand);
    if (!d.entitlement.arEnabled) throw new HttpError(403, "AR is not enabled for this brand");
    const songs = radioSongs(await fetchCatalog(url || catalogUrl));
    if (!songs.length) throw new HttpError(502, "the Radio song list came back empty, so nothing was changed");

    const out = { songs: songs.length, added: 0, rebuilt: 0, updated: 0, removed: 0, remaining: 0, failed: [], published: [], problems: [] };
    const radioTriggers = d.triggers.filter((t) => t.source?.kind === "radio");
    const byKey = new Map(radioTriggers.map((t) => [t.source.songKey, t]));
    const actionById = new Map(d.actions.map((a) => [a.id, a]));
    let changed = false;

    // VEC clips and the light MP3 for every song, a few songs at a time (folders are shared, so each folder is read once
    // per run). A run that is short on time keeps the clips and audio address each song already had.
    const folderCache = new Map(), clipsByKey = new Map(), streamByKey = new Map();
    for (let i = 0; i < songs.length; i += 8) {
      if (clock() - started > budgetMs / 2) break;
      const batch = songs.slice(i, i + 8);
      const [got, streams] = await Promise.all([
        Promise.all(batch.map((s) => songClips(s.songKey, folderCache))),
        Promise.all(batch.map((s) => songStream(s)))
      ]);
      batch.forEach((s, j) => { if (got[j]) clipsByKey.set(s.songKey, got[j]); streamByKey.set(s.songKey, streams[j]); });
    }

    for (const song of songs) {
      let t = byKey.get(song.songKey);
      const needsMarker = !t || !t.target || t.source.artworkUrl !== song.artworkUrl;
      if (needsMarker) {
        if (clock() - started > budgetMs) { out.remaining++; continue; }
        try {
          const rebuilt = !!t;
          t = await buildMarker(brand, song, t);
          byKey.set(song.songKey, t);
          if (rebuilt) out.rebuilt++; else out.added++;
          changed = true;
        } catch (e) {
          out.failed.push({ songKey: song.songKey, title: song.title, error: String(e?.message || e).slice(0, 200) });
          continue;
        }
      }
      // The song action follows the Radio's title, artist, audio and shop link.
      const actionId = t.source.actionId;
      const have = actionById.get(actionId);
      const audioUrl = streamByKey.has(song.songKey) ? streamByKey.get(song.songKey) || song.audioUrl : have?.audioUrl || song.audioUrl;
      const want = songAction({ ...song, audioUrl, clips: clipsByKey.has(song.songKey) ? clipsByKey.get(song.songKey) : have?.clips }, t.imageKey);
      if (!have || !sameAction(have, want)) {
        const stamp = now().toISOString();
        await store.put(brand, `ACTION#${actionId}`, { ...(have || {}), ...want, id: actionId, managed: "radio", createdAt: have?.createdAt || stamp, updatedAt: stamp });
        if (have && !needsMarker) out.updated++;
        changed = true;
      }
      // One rule per song cover, song action first; actions added by hand in Elettro OS stay.
      const rule = d.rules.find((r) => r.triggerId === t.id);
      if (!rule) {
        const id = newId(), stamp = now().toISOString();
        await store.put(brand, `RULE#${id}`, { id, triggerId: t.id, actionIds: [actionId], order: 0, createdAt: stamp, updatedAt: stamp });
        changed = true;
      } else if (!rule.actionIds.includes(actionId)) {
        await store.put(brand, `RULE#${rule.id}`, { ...rule, actionIds: [actionId, ...rule.actionIds].slice(0, 10), updatedAt: now().toISOString() });
        changed = true;
      }
    }

    // Songs hidden or removed in Radio: their markers come out of every set.
    const keep = new Set(songs.map((s) => s.songKey));
    for (const t of radioTriggers.filter((t) => !keep.has(t.source.songKey))) {
      for (const r of d.rules.filter((r) => r.triggerId === t.id)) await store.del(brand, `RULE#${r.id}`);
      for (const s of d.sets.filter((s) => s.triggerIds.includes(t.id))) {
        await store.put(brand, `SET#${s.id}`, { ...s, triggerIds: s.triggerIds.filter((x) => x !== t.id), updatedAt: now().toISOString() });
      }
      const usedElsewhere = d.qrs.some((q) => q.actionId === t.source.actionId);
      if (!usedElsewhere) await store.del(brand, `ACTION#${t.source.actionId}`);
      await store.del(brand, `TRIGGER#${t.id}`);
      out.removed++;
      changed = true;
    }

    // Sets: every song with a marker (newest first), and the newest few.
    d = await load(brand);
    const live = songs.map((s) => byKey.get(s.songKey)).filter((t) => t && t.target && d.triggers.some((x) => x.id === t.id)).map((t) => t.id);
    const all = await upsertSet(brand, d, RADIO_SET, live.slice(0, v.LIMITS.triggersPerSet));
    const fresh = await upsertSet(brand, d, FEATURED_SET, live.slice(0, Math.max(1, Math.min(featured, v.LIMITS.triggersPerSet))));
    if (live.length > v.LIMITS.triggersPerSet) out.problems.push(`only the newest ${v.LIMITS.triggersPerSet} of ${live.length} songs fit in one scanner`);

    // The printed code for the full scanner, made once.
    let qrMade = false;
    if (!d.qrs.some((q) => q.slug === RADIO_QR.slug) && !d.items.some((i) => i.SK === `SLUG#qrs#${RADIO_QR.slug}`)) {
      const id = newId(), stamp = now().toISOString();
      await store.put(brand, `SLUG#qrs#${RADIO_QR.slug}`, { id, slug: RADIO_QR.slug });
      await store.put(brand, `QR#${id}`, { id, ...v.qr({ name: RADIO_QR.name, slug: RADIO_QR.slug, mode: "scanner", setId: all.set.id }), managed: "radio", createdAt: stamp, updatedAt: stamp });
      qrMade = true;
    }

    if (changed || all.changed || fresh.changed || qrMade) {
      for (const s of [all.set, fresh.set]) {
        if (!s.triggerIds.length) continue;
        try {
          await publishSet(brand, s.id);
          out.published.push(s.slug);
        } catch (e) {
          out.problems.push(`${s.name} was not published: ${e.message}${e.problems ? " (" + e.problems.slice(0, 3).join("; ") + ")" : ""}`);
        }
      }
      if (!out.published.length) await republishIndex(brand);
    }
    out.covers = live.length;
    out.seconds = Math.round((clock() - started) / 100) / 10;
    return out;
  }

  return { sync, fetchCatalog };
}
