// Planner V2: config-driven week planning. Code enforces the rules (pool, cooldowns,
// cadence, sector mix); an optional curator may only choose among candidates that
// already passed them, and every choice is re-validated here.
import { createHash } from "node:crypto";
import { placementRule, slideRange } from "./publishing-formats.mjs";

export const PLANNER_VERSION = "planner-v2.0";
const AUDIO_ONLY_TAGS = ["no-audio", "silent-audio", "no-music"];

// Instagram's publishing API takes JPEG photos only (rule #1, Dean 2026-11-06, every brand). The meta publisher checks the
// file name, so the planner checks the same thing and never picks a PNG/WebP/etc. photo for an Instagram post or Story.
const JPEG_NAME = /\.jpe?g$/i;
export function instagramRejectsPhoto(asset) {
  if (asset.kind !== "image") return false;
  const name = String(asset.sourcePath || asset.filename || "");
  return !!name && !JPEG_NAME.test(name);
}
export const DURATION_BUCKETS = ["under-15s", "15-30s", "30-60s", "1-3min", "3min-plus"];
const DAY_MS = 86400000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export const DEFAULT_PLANNER_SETTINGS = {
  version: 1,
  pool: { aspectRatios: [], kinds: [], excludeTagsAny: [] },
  // Placements every brand gets unless its own settings define them. Pinterest pins photos
  // (2:3 is Pinterest's ideal, 4:5 and 1:1 also work) and 9:16 clips as video Pins.
  placements: {
    "pinterest:pin": { kinds: ["image"], aspectRatios: ["2x3", "4x5", "1x1"] },
    "pinterest:video": { kinds: ["video"], aspectRatios: ["9x16"], maxDurationBucket: "1-3min", preferredDurationBuckets: ["15-30s", "30-60s"] },
    // A TikTok video post is a video, never a still (a brand pool that allows images used to put a PNG in a TikTok video slot).
    "tiktok:video": { kinds: ["video"] }
  },
  sectors: [],
  minPoolForSector: 3,
  exploration: { default: 0 },
  cooldowns: { assetDays: 30, songDays: 1, productDays: 15 },
  newBatchBoostDays: 14,
  syntheticTagsAny: [],
  readyTagsAny: [],
  candidatesPerSlot: 5
};

export function resolvePlannerSettings(brandSettings) {
  const raw = (brandSettings && typeof brandSettings === "object" && brandSettings.planner) || {};
  return {
    ...DEFAULT_PLANNER_SETTINGS,
    ...raw,
    pool: { ...DEFAULT_PLANNER_SETTINGS.pool, ...(raw.pool || {}) },
    placements: { ...DEFAULT_PLANNER_SETTINGS.placements, ...(raw.placements || {}) },
    exploration: { ...DEFAULT_PLANNER_SETTINGS.exploration, ...(raw.exploration || {}) },
    cooldowns: { ...DEFAULT_PLANNER_SETTINGS.cooldowns, ...(raw.cooldowns || {}) },
    // Carousel slide ranges set from Review live beside the planner block so a reseed never wipes them.
    carouselSlides: (brandSettings && typeof brandSettings === "object" && brandSettings.carouselSlides) || {},
    // Approved results boosts (planner-changes.mjs), versioned; v1 = rules only. Lives beside the planner block like carouselSlides.
    weights: normalizeWeights(brandSettings && typeof brandSettings === "object" ? brandSettings.plannerWeights : null)
  };
}

export const MAX_PERFORMANCE_POINTS = 20;
export function normalizeWeights(raw) {
  const boosts = Array.isArray(raw?.boosts) ? raw.boosts.filter((b) => b && b.assetId && Number.isFinite(Number(b.points))) : [];
  return { version: Number(raw?.version) || 1, boosts };
}

/** Points an approved boost gives this asset on this account: its own points on the account it won on, cross-post points elsewhere; capped. */
export function boostFor(weights, socialAccountId, assetId) {
  let total = 0;
  for (const b of weights?.boosts || []) {
    if (b.assetId !== assetId) continue;
    total += b.homeAccountId === socialAccountId ? Number(b.points) || 0 : Number(b.crossPoints) || 0;
  }
  return Math.max(-MAX_PERFORMANCE_POINTS, Math.min(MAX_PERFORMANCE_POINTS, total));
}

// ---------- dates (same conventions as index.mjs) ----------

export function addDaysToYmd(ymd, days) {
  const [y, m, d] = ymd.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  return date.toISOString().slice(0, 10);
}

export function weekdayOfYmd(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay()];
}

export function ymdInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const v = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${v.year}-${v.month}-${v.day}`;
}

export function localDateTimeToUtc(ymd, hhmm, timeZone) {
  const [y, m, d] = ymd.split("-").map(Number);
  const [hour, minute] = String(hhmm || "12:00").split(":").map(Number);
  const desired = Date.UTC(y, m - 1, d, hour || 0, minute || 0, 0);
  let utcMillis = desired;
  for (let i = 0; i < 2; i += 1) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
    }).formatToParts(new Date(utcMillis));
    const v = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const rendered = Date.UTC(Number(v.year), Number(v.month) - 1, Number(v.day), Number(v.hour === "24" ? "0" : v.hour), Number(v.minute), 0);
    utcMillis += desired - rendered;
  }
  return new Date(utcMillis);
}

/** Monday on or after `fromYmd` (a full Mon–Sun week for approval). */
export function nextWeekStart(fromYmd) {
  const offset = (8 - WEEKDAYS.indexOf(weekdayOfYmd(fromYmd))) % 7;
  return addDaysToYmd(fromYmd, offset === 0 ? 7 : offset);
}

function minutesOf(hhmm, fallback) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ""));
  return match ? Number(match[1]) * 60 + Number(match[2]) : fallback;
}

function hhmmOf(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

// ---------- asset facts ----------

const tagsOf = (asset) => (Array.isArray(asset?.tags) ? asset.tags : []).map((t) => String(t).toLowerCase());
const hasAny = (tags, wanted) => Array.isArray(wanted) && wanted.some((t) => tags.includes(String(t).toLowerCase()));

export function songKeyOf(asset) {
  const tag = tagsOf(asset).find((t) => t.startsWith("song:"));
  return tag ? tag.slice(5) : null;
}

export function durationBucketOf(asset) {
  if (Number.isFinite(asset?.durationMs) && asset.durationMs > 0) {
    const s = asset.durationMs / 1000;
    return s < 15 ? "under-15s" : s < 30 ? "15-30s" : s < 60 ? "30-60s" : s < 180 ? "1-3min" : "3min-plus";
  }
  const tags = tagsOf(asset);
  return DURATION_BUCKETS.find((b) => tags.includes(b)) || null;
}

export function sectorsOf(asset, settings) {
  const tags = tagsOf(asset);
  const group = String(asset?.contentGroup || "").toLowerCase();
  return settings.sectors
    .filter((s) => hasAny(tags, s.match?.tagsAny) ||
      (Array.isArray(s.match?.tagSetsAny) && s.match.tagSetsAny.some((set) => set.length && set.every((t) => tags.includes(String(t).toLowerCase())))) ||
      (Array.isArray(s.match?.contentGroupsAny) && s.match.contentGroupsAny.some((g) => String(g).toLowerCase() === group)))
    .map((s) => s.slug);
}

/**
 * Sector requirements that make a post honest: a radio post needs the song's own
 * radio page, a streaming post needs a streaming link on the song record.
 */
// A released song without its own streaming link can still point to the artist profile.
const REQUIREMENTS = {
  radioLink: (facts) => Boolean(facts?.radioUrl),
  // Song link posts: the song's own share page (its Open Graph artwork makes the link card) and the artwork itself.
  songShare: (facts) => Boolean(facts?.shareUrl && facts?.artworkUrl),
  streamingLink: (facts, asset, settings) => Boolean(facts?.spotifyUrl || facts?.appleMusicUrl || facts?.youtubeMusicUrl) ||
    (Boolean(settings?.links?.streaming?.spotify) && hasAny(tagsOf(asset), settings?.releasedTagsAny))
};

/**
 * Song link posts (placement "songlink", publishing-formats.mjs) ignore the brand's pillars: every slot is one song, picked
 * from the brand's song-tagged assets (the asset is only the planning record; the post shows the song page's link card).
 */
export const SONG_LINK_SECTOR = { slug: "song-link", priority: 1, share: 1, requires: ["songShare"] };
// Song link posts are planned from the Stashbox Radio songs themselves (Dean 2026-12-02: each post uses the song's own
// graphic), not from the brand's clips. Each visible song with artwork becomes a planning record; the post's card carries
// the artwork. Which artists count per brand: Brand.settings.planner.sources.songLinkArtists, else these defaults
// (an artist matches when its name starts with one of them; an empty list = every song, as for Elettro).
export const SONG_LINK_ARTISTS = { stashbox: ["stashbox"], therasbox: ["the ras box"], elettro: ["stashbox", "tahiti cora"] };
export const SONG_LINK_ID_PREFIX = "songlink:";
export function songLinkAssets(catalog, brandSlug, artists) {
  const wanted = (Array.isArray(artists) ? artists : SONG_LINK_ARTISTS[brandSlug] || []).map((a) => String(a).trim().toLowerCase()).filter(Boolean);
  return (catalog || [])
    .filter((s) => (s.public_visibility || "visible") === "visible" && /^[a-z0-9][a-z0-9-]*$/.test(String(s.song_key || ""))
      && (s.resolved_artwork_url || s.song_artwork_url))
    .filter((s) => !wanted.length || wanted.some((w) => String(s.artist || "").trim().toLowerCase().startsWith(w)))
    .map((s) => ({ id: `${SONG_LINK_ID_PREFIX}${s.song_key}`, songLinkRecord: true, filename: `${s.song_key}.jpg`,
      title: s.display_title || s.song_name || s.song_key, kind: "image", aspectRatioLabel: "16x9", tags: [`song:${s.song_key}`],
      priority: "normal", eligibilityType: "evergreen", allowedDestinations: [], excludedDestinations: [], createdAt: s.created_at || null }));
}

export const isSongLinkPlacement = (placement) => String(placement || "").toLowerCase() === "songlink";
/** The sectors one account plans from: the brand's pillars, or the single song-link sector for song link posts. */
export function sectorsForAccount(account, settings) {
  return isSongLinkPlacement(account?.placement) ? [SONG_LINK_SECTOR] : settings.sectors;
}
const inSector = (asset, sector, settings) => sector.slug === SONG_LINK_SECTOR.slug ? Boolean(songKeyOf(asset)) : sectorsOf(asset, settings).includes(sector.slug);

export function meetsSectorRequirements(asset, sector, songFacts, settings) {
  const facts = songFacts?.[songKeyOf(asset)];
  return (sector.requires || []).every((r) => REQUIREMENTS[r] ? REQUIREMENTS[r](facts, asset, settings) : false);
}

/** Which value of a balance group (e.g. which show) an asset belongs to, or null. */
export function balanceValueOf(asset, group) {
  const tags = tagsOf(asset);
  const hit = Object.entries(group.values || {}).find(([, m]) => hasAny(tags, m.tagsAny) ||
    (Array.isArray(m.tagSetsAny) && m.tagSetsAny.some((set) => set.length && set.every((t) => tags.includes(String(t).toLowerCase())))));
  return hit ? hit[0] : null;
}

// A clip's spoken/sung language: a tag naming one ("german", "lang:de", "language:spanish") wins;
// otherwise the brand's language, which is English unless listed here or set as Brand.settings.language.
// Bare two-letter tags don't count; they are too easy to hit by accident.
const BRAND_LANGUAGES = { solarmeister: "de", "neckermann-strom": "de" };

export function brandLanguage(slug, settings) {
  const set = settings && typeof settings === "object" ? settings.language : null;
  return typeof set === "string" && /^[a-z]{2}$/.test(set) ? set : BRAND_LANGUAGES[slug] || "en";
}

const LANGUAGES = {
  en: ["english"], de: ["german", "deutsch"], es: ["spanish", "espanol", "español"], fr: ["french", "francais", "français"],
  it: ["italian", "italiano"], pt: ["portuguese", "portugues", "português"], nl: ["dutch"], ja: ["japanese"], ko: ["korean"],
  zh: ["chinese", "mandarin"], hi: ["hindi"], ar: ["arabic"], ru: ["russian"], he: ["hebrew"]
};
const LANGUAGE_BY_NAME = new Map(Object.entries(LANGUAGES).flatMap(([code, names]) => names.map((n) => [n, code])));

export function languageOf(asset, fallback = "en") {
  for (const tag of tagsOf(asset)) {
    const prefixed = tag.match(/^(?:lang|language)[:\-_](.+)$/)?.[1];
    const code = prefixed ? (LANGUAGES[prefixed] ? prefixed : LANGUAGE_BY_NAME.get(prefixed)) : LANGUAGE_BY_NAME.get(tag);
    if (code) return code;
  }
  return fallback;
}

export function isSynthetic(asset, settings) {
  return hasAny(tagsOf(asset), settings.syntheticTagsAny);
}

// ---------- carousel slides ----------
const dirOf = (path) => String(path || "").replace(/\\/g, "/").replace(/\/[^/]*$/, "").toLowerCase();
/** `every-angle-slide-02-4x5.jpg` → { prefix: "every-angle", n: 2 }; null when the file is not part of a numbered slide set. */
export function slideSetOf(asset) {
  const m = String(asset?.filename || "").toLowerCase().match(/^(.*?)-slide-(\d{1,3})(?:-[^.]*)?\.[a-z0-9]+$/);
  return m ? { prefix: m[1], n: Number(m[2]) } : null;
}
/**
 * The product an image shows: its Shopify product id, else its `product:<handle>` tag (Stashbox), else its
 * `produkt-<handle>` tag when it also carries `product-link` (SolarMeister, same rule as productUrlFromTags); null otherwise.
 */
export function productKeyOf(asset) {
  if (asset?.shopifyProductId) return `id:${asset.shopifyProductId}`;
  const tags = tagsOf(asset);
  const tag = tags.find((t) => t.startsWith("product:"));
  if (tag) return tag;
  const produkt = tags.includes("product-link") ? tags.find((t) => t.startsWith("produkt-")) : null;
  return produkt ? `product:${produkt.slice("produkt-".length)}` : null;
}
/** The same picture filed twice (e.g. in two folders) has the same file name: keep the first of each name. */
export function uniquePictures(assets) {
  const seen = new Set();
  return assets.filter((a) => {
    const key = String(a?.filename || a?.id || "").toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
/**
 * The images that belong in a carousel with `lead`, best first (Dean 2026-11-07: a carousel shows ONE product):
 *   1. "set": the lead's own numbered slide set (same folder, same name before -slide-NN), in slide order;
 *   2. "product": other images of the same product, in folder/filename order;
 *   3. "generic": the lead is not a product, so other non-product images of the pillar (`sectorImages`, ranked) may join.
 * A product lead never borrows another product's images. `pool` = images this account may post that day.
 */
export function carouselMates(lead, pool, sectorImages = []) {
  const others = pool.filter((a) => a.id !== lead.id && a.kind === "image");
  const set = slideSetOf(lead);
  if (set) {
    const mates = others.filter((a) => dirOf(a.sourcePath) === dirOf(lead.sourcePath) && slideSetOf(a)?.prefix === set.prefix)
      .sort((x, y) => slideSetOf(x).n - slideSetOf(y).n);
    if (mates.length) return { how: "set", mates };
  }
  const product = productKeyOf(lead);
  if (product || set) {
    const mates = product ? others.filter((a) => productKeyOf(a) === product)
      .sort((x, y) => String(x.sourcePath || x.filename).localeCompare(String(y.sourcePath || y.filename))) : [];
    return { how: "product", mates };
  }
  return { how: "generic", mates: sectorImages.filter((a) => a.id !== lead.id && a.kind === "image" && !productKeyOf(a) && !slideSetOf(a)) };
}

export function eligibleOn(asset, ymd) {
  if (asset.eligibilityType === "one_time") {
    const from = asset.eligibleFrom ? String(asset.eligibleFrom).slice(0, 10) : null;
    const until = asset.eligibleUntil ? String(asset.eligibleUntil).slice(0, 10) : null;
    if ((from && ymd < from) || (until && ymd > until)) return false;
  }
  if (asset.eligibilityType === "annual") {
    const mmdd = Number(ymd.slice(5, 7) + ymd.slice(8, 10));
    const from = Number(asset.annualFromMmdd || 0);
    const until = Number(asset.annualUntilMmdd || 0);
    if (from && until && (from <= until ? (mmdd < from || mmdd > until) : !(mmdd >= from || mmdd <= until))) return false;
  }
  return true;
}

/** Hard pool rules for one account. Returns null when allowed, otherwise the reason. */
export function poolRejection(asset, account, settings) {
  const tags = tagsOf(asset);
  const { pool } = settings;
  const dest = String(account.destination).toLowerCase();
  const rule = placementRule(settings, dest, String(account.placement).toLowerCase());
  // A placement may override the brand pool, e.g. youtube:video takes 16x9 long-form while Shorts stay 9x16.
  const kinds = rule.kinds || pool.kinds;
  const aspectRatios = rule.aspectRatios || pool.aspectRatios;
  if (kinds.length && !kinds.includes(asset.kind)) return "kind";
  // A PDF is never a video or photo: only a placement that lists "document" can plan one.
  if (asset.kind === "document" && !kinds.includes("document")) return "kind";
  if (aspectRatios.length && !aspectRatios.includes(asset.aspectRatioLabel)) return "aspect";
  if (dest === "instagram" && instagramRejectsPhoto(asset)) return "format";
  // no-audio / silent-audio / no-music describe sound, so they can only exclude video (a photo never has audio and
  // was wrongly kept out of every pool when its pipeline stamped it "no-audio").
  const soundless = asset.kind === "image" || asset.kind === "carousel" || asset.kind === "document";
  const excludeTags = soundless ? (pool.excludeTagsAny || []).filter((t) => !AUDIO_ONLY_TAGS.includes(String(t).toLowerCase())) : pool.excludeTagsAny;
  if (hasAny(tags, excludeTags)) return "excluded-tag";
  // TikTok refuses videos under 23 fps; the linked 30 fps file is planned instead (tiktok-versions.mjs).
  if (dest === "tiktok" && tags.includes("under-23fps")) return "frame-rate";
  const allowed = Array.isArray(asset.allowedDestinations) ? asset.allowedDestinations : [];
  const excluded = Array.isArray(asset.excludedDestinations) ? asset.excludedDestinations : [];
  if (excluded.includes(dest) || (allowed.length && !allowed.includes(dest))) return "destination";
  // A file over a placement's size cap would only fail at publish time (Bluesky refuses videos over 100 MB), so never plan it.
  if (rule.maxBytes && Number(asset.fileSizeBytes) > rule.maxBytes) return "size";
  const bucket = durationBucketOf(asset);
  if (rule.maxDurationBucket && bucket &&
      DURATION_BUCKETS.indexOf(bucket) > DURATION_BUCKETS.indexOf(rule.maxDurationBucket)) return "duration";
  if (rule.minDurationBucket && (!bucket ||
      DURATION_BUCKETS.indexOf(bucket) < DURATION_BUCKETS.indexOf(rule.minDurationBucket))) return "duration";
  return null;
}

// ---------- slots ----------

// Posting-time strategy (Dean, 2026-10-31). Every network has a daily window; a format's posts for a day sit at EQUAL
// distances inside it (so adding or removing a post re-spaces all of them), each on any minute of the hour but :00 :15 :30 :45. Windows are local to the account. Bluesky and Mastodon run 8 AM to 8 PM with most posts (70%) from 9 to 5.
// A brand can override a network with Brand.settings.planner.postingTimes.<destination> = { start, end, days, peak }.
export const TIME_PROFILES = {
  linkedin: { start: "08:00", end: "20:00", days: ["mon", "tue", "wed", "thu", "fri"] },
  bluesky: { start: "08:00", end: "20:00", peak: { start: "09:00", end: "17:00", share: 0.7 } },
  mastodon: { start: "08:00", end: "20:00", peak: { start: "09:00", end: "17:00", share: 0.7 } },
  default: { start: "09:00", end: "21:00" }
};
export const timeProfileOf = (destination, override) => ({ ...(TIME_PROFILES[String(destination).toLowerCase()] || TIME_PROFILES.default), ...(override || {}) });
// Every minute of the hour is a fair time to post (the analytics will say which work best) except the four exact quarter
// marks, :00 :15 :30 :45. The seeded phase and nudge below spread the minutes around the hour; it need not be exact.
export const goodMinute = (m) => ![0, 15, 30, 45].includes(((m % 60) + 60) % 60);
function nearestGoodMinute(t, lo, hi, h) {
  for (let d = 0; d <= 15; d += 1) {
    const order = h % 2 ? [d, -d] : [-d, d];
    for (const step of order) if (t + step >= lo && t + step <= hi && goodMinute(t + step)) return t + step;
  }
  return t;
}
const SAME_NETWORK_GAP = 7; // minutes between two formats of one network
const ANY_GAP = 2; // minutes between any two of a brand's posts

function hashInt(...parts) {
  return parseInt(createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 8), 16);
}

// The window as segments with the share of the day's posts each takes.
function segmentsOf(profile, from = 0) {
  const s = minutesOf(profile.start, 9 * 60), e = Math.max(s, minutesOf(profile.end, 21 * 60));
  let segs;
  if (profile.peak) {
    const ps = Math.max(s, minutesOf(profile.peak.start, s)), pe = Math.min(e, Math.max(ps, minutesOf(profile.peak.end, e)));
    const share = profile.peak.share ?? 0.7;
    const rest = 1 - share, before = ps - s, after = e - pe, tot = before + after;
    segs = [{ start: ps, end: pe, share }];
    if (before > 0) segs.push({ start: s, end: ps, share: tot ? rest * (before / tot) : 0 });
    if (after > 0) segs.push({ start: pe, end: e, share: tot ? rest * (after / tot) : 0 });
    segs.sort((a, b) => a.start - b.start);
  } else segs = [{ start: s, end: e, share: 1 }];
  // Only what is still ahead (a replan late in the day); a sliver too short to hold a post is dropped.
  segs = segs.map((g) => ({ ...g, start: Math.max(g.start, from) })).filter((g) => g.end - g.start >= 10);
  const total = segs.reduce((n, g) => n + g.share, 0) || 1;
  return segs.map((g) => ({ ...g, share: g.share / total }));
}

// Whole posts per segment (largest remainder), never more than one post per 8 minutes of a segment.
function allocate(n, segs) {
  const cap = segs.map((g) => Math.max(1, Math.floor((g.end - g.start) / 8)));
  const raw = segs.map((g) => g.share * n);
  const counts = raw.map((r, i) => Math.min(cap[i], Math.floor(r)));
  let left = n - counts.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0]).map((x) => x[1]);
  for (let pass = 0; left > 0 && pass < 50; pass += 1) {
    for (const i of order) if (left > 0 && counts[i] < cap[i]) { counts[i] += 1; left -= 1; }
  }
  return counts;
}

// n posts at equal distances; each segment's posts sit in the middle of equal parts of it, nudged by a few minutes.
export function spreadMinutes(n, profile, seed, from = 0) {
  const segs = segmentsOf(profile, from);
  if (!segs.length || !n) return [];
  const counts = allocate(n, segs);
  const out = [];
  segs.forEach((g, gi) => {
    const c = counts[gi], gap = (g.end - g.start) / (c || 1);
    // The whole row of equal gaps slides by a seeded amount (the gaps stay equal), so rows do not all start on the hour.
    const phase = ((hashInt(seed, gi, "phase") % 1000) / 1000 - 0.5) * 0.8 * gap;
    for (let k = 0; k < c; k += 1) {
      const h = hashInt(seed, gi, k);
      // The spot at equal distances, then any allowed minute within a few minutes of it (picked by the seed, so it is
      // repeatable but not a pattern); the gaps stay close to equal.
      const base = Math.round(g.start + (k + 0.5) * gap + phase);
      const radius = Math.max(5, Math.min(9, Math.floor(gap / 6)));
      const choices = [];
      for (let t = base - radius; t <= base + radius; t += 1) if (t > g.start && t < g.end && goodMinute(t)) choices.push(t);
      out.push(choices.length ? choices[h % choices.length] : nearestGoodMinute(Math.min(g.end - 1, Math.max(g.start + 1, base)), g.start + 1, g.end - 1, h));
    }
  });
  return out.sort((a, b) => a - b);
}

function makeSlot(account, ymd, local, timeZone) {
  return {
    slotId: `${account.socialAccountId}:${ymd}:${local}`,
    socialAccountId: account.socialAccountId,
    destination: String(account.destination).toLowerCase(),
    placement: account.placement,
    accountName: account.accountName,
    publishingMode: account.publishingMode,
    ymd,
    localTime: local,
    scheduledFor: localDateTimeToUtc(ymd, local, account.timezone || timeZone).toISOString()
  };
}

/** Spread postsPerWeek over the allowed days, then equally across each day's window. */
export function buildSlots(account, weekStart, timeZone, profile = timeProfileOf(account.destination)) {
  const days = [];
  const own = (account.preferredDays || []).map((d) => String(d).slice(0, 3).toLowerCase());
  const preferred = own.length ? own : (profile.days || []).map((d) => String(d).slice(0, 3).toLowerCase());
  for (let i = 0; i < 7; i += 1) {
    const ymd = addDaysToYmd(weekStart, i);
    if (!preferred.length || preferred.includes(weekdayOfYmd(ymd).toLowerCase())) days.push(ymd);
  }
  const total = Math.max(0, Math.round(Number(account.postsPerWeek) || 0));
  if (!days.length || !total) return [];
  const slots = [];
  days.forEach((ymd, dayIndex) => {
    const count = Math.floor((total * (dayIndex + 1)) / days.length) - Math.floor((total * dayIndex) / days.length);
    for (const minute of spreadMinutes(count, profile, `${account.socialAccountId}:${account.placement}:${ymd}`)) {
      slots.push(makeSlot(account, ymd, hhmmOf(minute), timeZone));
    }
  });
  return slots;
}

/**
 * The slots to plan for one account: the week's grid minus the past, except that today is topped up to its
 * daily count. `doneToday` is how many posts of this format already went out today (ledger); today keeps
 * (day's count - done) slots, spread equally across what is left of the window. A replan late in the day
 * therefore neither repeats the posts that went out nor drops the rest of the day's quota.
 */
export function slotsToPlan(account, weekStart, timeZone, now, doneToday = 0, profile = timeProfileOf(account.destination)) {
  const all = buildSlots(account, weekStart, timeZone, profile);
  const future = all.filter((s) => new Date(s.scheduledFor) > now);
  const tz = account.timezone || timeZone;
  const today = ymdInTimeZone(now, tz);
  const todays = all.filter((s) => s.ymd === today);
  if (!todays.length) return future;
  const need = Math.max(0, todays.length - Math.max(0, Number(doneToday) || 0));
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour12: false, hour: "2-digit", minute: "2-digit" })
    .formatToParts(now).map((p) => [p.type, p.value]));
  const nowMin = (Number(parts.hour === "24" ? "0" : parts.hour) * 60) + Number(parts.minute);
  const rest = future.filter((s) => s.ymd !== today);
  // 20 minutes of lead, so a slot is never already due when it is saved.
  const minutes = spreadMinutes(need, profile, `${account.socialAccountId}:${account.placement}:${today}:top`, nowMin + 20);
  const topped = minutes.map((m) => makeSlot(account, today, hhmmOf(m), timeZone));
  return [...topped, ...rest];
}

/**
 * Pull apart slots that landed too close: two formats of one network need SAME_NETWORK_GAP minutes between them, and
 * no two posts of the brand may sit within ANY_GAP minutes. The later slot moves a minute at a time (later first, then
 * earlier) to the nearest free odd minute inside its window; equal spacing within a format is otherwise untouched.
 * `slotLists` are the per-account slot arrays; slots are changed in place.
 */
export function separateSlots(slotLists, tzOf, profileOf = (d) => timeProfileOf(d)) {
  const byDay = new Map();
  for (const s of slotLists.flat()) byDay.set(s.ymd, [...(byDay.get(s.ymd) || []), s]);
  const minuteOf = (s) => minutesOf(s.localTime, 0);
  for (const day of byDay.values()) {
    day.sort((a, b) => minuteOf(a) - minuteOf(b) || a.slotId.localeCompare(b.slotId));
    const placed = [];
    for (const s of day) {
      const profile = profileOf(s.destination);
      const lo = minutesOf(profile.start, 0) + 1, hi = minutesOf(profile.end, 24 * 60) - 1;
      const clash = (m) => placed.some((p) => {
        const d = Math.abs(minuteOf(p) - m);
        return d < ANY_GAP || (p.socialAccountId === s.socialAccountId && p.placement !== s.placement && d < SAME_NETWORK_GAP);
      });
      const base = minuteOf(s);
      if (clash(base)) {
        for (let step = 1; step <= 25; step += 1) {
          const pick = [base + step, base - step].find((m) => m >= lo && m <= hi && goodMinute(m) && !clash(m));
          if (pick !== undefined) {
            s.localTime = hhmmOf(pick);
            s.slotId = `${s.socialAccountId}:${s.ymd}:${s.localTime}`;
            s.scheduledFor = localDateTimeToUtc(s.ymd, s.localTime, tzOf(s.socialAccountId)).toISOString();
            break;
          }
        }
      }
      placed.push(s);
    }
  }
}

/** Deterministic smooth weighted round-robin: sector order that tracks the shares. */
/**
 * Time tests (Dean, 2026-11-08): on the networks listed in `settings.timeTests`, about `share` (default 20%) of an account's slots move
 * out of the normal window into test bands next to it (default 6-9 am and 9 pm-midnight, the brand's own clock), taking turns between
 * bands. Exploration slots are never moved, so a slot tests one thing at a time; a slot whose new time has already passed stays put.
 * The analytics compare the bands (performance.mjs time bands). Pure: changes `slots` in place and returns how many moved.
 */
export function applyTimeTests(slots, account, timeTests, timeZone, now = new Date()) {
  const tt = timeTests && typeof timeTests === "object" ? timeTests : null;
  if (!tt || !tt.enabled) return 0;
  const destination = String(account.destination).toLowerCase();
  if (!(tt.destinations || []).map((d) => String(d).toLowerCase()).includes(destination)) return 0;
  const bands = (Array.isArray(tt.bands) && tt.bands.length ? tt.bands : [{ from: "06:00", to: "09:00" }, { from: "21:00", to: "23:59" }])
    .filter((b) => /^\d{2}:\d{2}$/.test(b.from) && /^\d{2}:\d{2}$/.test(b.to) && b.from < b.to);
  if (!bands.length) return 0;
  const flags = explorationFlags(slots.length, Math.min(0.5, Math.max(0, Number(tt.share ?? 0.2))));
  let owed = 0;
  let moved = 0;
  slots.forEach((slot, i) => {
    if (flags[i]) owed += 1;
    if (!owed || slot.exploration) return;
    const band = bands[moved % bands.length];
    const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
    const from = toMin(band.from);
    const span = Math.max(1, toMin(band.to) - from);
    let minute = from + Math.floor((jitter(slot.slotId, "time-test") / 3) * span);
    while (!goodMinute(minute) && minute < from + span) minute += 1;
    const local = hhmmOf(Math.min(minute, from + span - 1));
    const at = localDateTimeToUtc(slot.ymd, local, account.timezone || timeZone);
    if (at.getTime() <= now.getTime()) return;
    slot.timeTest = { band: `${band.from}-${band.to}`, movedFrom: slot.localTime };
    slot.localTime = local;
    slot.scheduledFor = at.toISOString();
    owed -= 1;
    moved += 1;
  });
  return moved;
}

export function sectorSequence(count, shares) {
  const entries = shares.filter((s) => s.share > 0);
  const totalShare = entries.reduce((sum, s) => sum + s.share, 0);
  if (!entries.length || !count) return Array(count).fill(null);
  const current = Object.fromEntries(entries.map((s) => [s.slug, 0]));
  const out = [];
  for (let i = 0; i < count; i += 1) {
    for (const s of entries) current[s.slug] += s.share / totalShare;
    const best = entries.reduce((a, b) => (current[b.slug] > current[a.slug] + 1e-9 ? b : a));
    current[best.slug] -= 1;
    out.push(best.slug);
  }
  return out;
}

export function explorationFlags(count, rate) {
  return Array.from({ length: count }, (_, i) => Math.floor((i + 1) * rate) > Math.floor(i * rate));
}

// ---------- selection ----------

function priorityScore(priority) {
  return priority === "hero" ? 40 : priority === "high" ? 25 : priority === "low" ? 0 : 10;
}

function jitter(...parts) {
  return parseInt(createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 6), 16) / 0xffffff * 3;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Plan one week. Pure: no I/O. `uses` are past or already-scheduled posts:
 * { socialAccountId, assetId, songKey, shopifyProductId, contentGroup, at (ISO) }.
 * `preferences` maps slotId -> assetId (from the curator); honored only if still valid.
 */
export function planWeek({ assets, accounts, settings, weekStart, timeZone, uses = [], now = new Date(), preferences = {}, songFacts = {}, doneToday = {}, songAssets = [] }) {
  const cd = settings.cooldowns;
  const results = [];
  const gaps = [];
  const sectorsWaiting = new Set();
  const planned = [];
  const assetById = new Map([...assets, ...songAssets].map((a) => [a.id, a]));
  const brandUsedAssets = new Set(uses.map((u) => u.assetId));

  // Per-account pool and the sectors that have enough content to take part this week.
  const profileOf = (destination) => timeProfileOf(destination, settings.postingTimes?.[String(destination).toLowerCase()]);
  const slotLists = accounts.map((account) => slotsToPlan(account, weekStart, timeZone, now, doneToday[`${account.socialAccountId}:${account.placement}`] || 0, profileOf(account.destination)));
  const tzByAccount = new Map(accounts.map((a) => [a.socialAccountId, a.timezone || timeZone]));
  separateSlots(slotLists, (id) => tzByAccount.get(id) || timeZone, profileOf);
  const perAccount = accounts.map((account, accountIndex) => {
    // Song link accounts plan from the Radio songs (songAssets), never from clips.
    const pool = isSongLinkPlacement(account.placement) ? songAssets : assets.filter((a) => !poolRejection(a, account, settings));
    const sectors = sectorsForAccount(account, settings);
    const bySector = Object.fromEntries(sectors.map((s) => [s.slug,
      pool.filter((a) => inSector(a, s, settings) && meetsSectorRequirements(a, s, songFacts, settings))]));
    // One song is enough for song link posts (the song cooldown spaces it out); pillars keep the brand's minimum pool.
    const active = sectors.filter((s) => bySector[s.slug].length >= (s === SONG_LINK_SECTOR ? 1 : settings.minPoolForSector || 1));
    sectors.filter((s) => !active.includes(s)).forEach((s) => sectorsWaiting.add(s.slug));
    const slots = slotLists[accountIndex];
    const sequence = sectorSequence(slots.length, active.map((s) => ({ slug: s.slug, share: s.share })));
    const rate = settings.exploration[String(account.destination).toLowerCase()] ?? settings.exploration.default ?? 0;
    const explore = explorationFlags(slots.length, rate);
    slots.forEach((slot, i) => { slot.sector = sequence[i]; slot.exploration = explore[i]; });
    applyTimeTests(slots, account, settings.timeTests, tzByAccount.get(account.socialAccountId) || timeZone, now);
    return { account, pool, bySector, active, slots };
  });

  const allSlots = perAccount.flatMap((p) => p.slots.map((slot) => ({ slot, ctx: p })))
    .sort((a, b) => a.slot.scheduledFor.localeCompare(b.slot.scheduledFor) || a.slot.slotId.localeCompare(b.slot.slotId));

  for (const { slot, ctx } of allSlots) {
    const at = new Date(slot.scheduledFor);
    const history = [...uses, ...planned].filter((u) => u.socialAccountId === slot.socialAccountId);
    const weekStartMs = localDateTimeToUtc(weekStart, "00:00", timeZone).getTime();
    const thisWeek = history.filter((u) => new Date(u.at).getTime() >= weekStartMs);

    // A song link post links to a song; its asset is only the planning record. So it ignores asset and product
    // cooldowns (the same merch clip may be a Reel this week), and the song cooldown counts only other song links.
    // Likewise a song link use never blocks an asset or song for the account's other formats.
    const songLinkSlot = isSongLinkPlacement(slot.placement);
    const blockedBy = (asset) => {
      const song = songKeyOf(asset);
      for (const u of history) {
        if (isSongLinkPlacement(u.placement) !== songLinkSlot) continue;
        const gapDays = Math.abs(at.getTime() - new Date(u.at).getTime()) / DAY_MS;
        if (songLinkSlot) {
          if (song && u.songKey === song && gapDays < cd.songDays) return "song-cooldown";
          continue;
        }
        if (u.assetId === asset.id && gapDays < cd.assetDays) return "asset-cooldown";
        if (song && u.songKey === song && gapDays < cd.songDays) return "song-cooldown";
        if (asset.shopifyProductId && u.shopifyProductId === asset.shopifyProductId && gapDays < cd.productDays) return "product-cooldown";
      }
      if (!eligibleOn(asset, slot.ymd)) return "eligibility";
      return null;
    };

    const score = (asset) => {
      const song = songKeyOf(asset);
      const lastUse = history.filter((u) => u.assetId === asset.id).map((u) => new Date(u.at).getTime()).sort((a, b) => b - a)[0];
      const freshness = lastUse ? Math.min(40, Math.max(0, (at.getTime() - lastUse) / DAY_MS - cd.assetDays)) : 40;
      const ageDays = asset.createdAt ? (at.getTime() - new Date(asset.createdAt).getTime()) / DAY_MS : Infinity;
      const newBatch = ageDays < settings.newBatchBoostDays ? 15 * (1 - Math.max(0, ageDays) / settings.newBatchBoostDays) : 0;
      const songRepeats = song ? thisWeek.filter((u) => u.songKey === song).length : 0;
      const groupRepeats = asset.contentGroup ? thisWeek.filter((u) => u.contentGroup === asset.contentGroup).length : 0;
      const rule = placementRule(settings, slot.destination, String(slot.placement).toLowerCase());
      // Keep groups like the two shows in balance within a sector: favor the value used least this week.
      let balance = 0;
      for (const group of settings.balance || []) {
        if (group.sectors && !group.sectors.includes(slot.sector)) continue;
        const mine = balanceValueOf(asset, group);
        if (!mine) continue;
        const counts = Object.fromEntries(Object.keys(group.values).map((v) => [v, 0]));
        for (const u of thisWeek) {
          const used = assetById.get(u.assetId);
          const v = used ? balanceValueOf(used, group) : null;
          if (v) counts[v] += 1;
        }
        const least = Math.min(...Object.values(counts));
        balance += counts[mine] === least ? (group.weight ?? 12) : -4 * (counts[mine] - least);
      }
      const breakdown = {
        balance,
        freshness: round2(freshness),
        newBatch: round2(newBatch),
        priority: priorityScore(asset.priority),
        songVariety: -10 * songRepeats,
        groupVariety: -4 * groupRepeats,
        ready: hasAny(tagsOf(asset), settings.readyTagsAny) ? 8 : 0,
        durationFit: (rule.preferredDurationBuckets || []).includes(durationBucketOf(asset)) ? 6 : 0,
        exploration: slot.exploration
          ? (song && !history.some((u) => u.songKey === song) ? 25 : 0) + (brandUsedAssets.has(asset.id) ? 0 : 10)
          : 0,
        tiebreak: round2(jitter(asset.id, slot.slotId))
      };
      // Results feed in only through boosts Dean approved (planner-changes.mjs); the part is left out when it is zero.
      const performance = boostFor(settings.weights, slot.socialAccountId, asset.id);
      if (performance) breakdown.performance = performance;
      return { total: round2(Object.values(breakdown).reduce((s, v) => s + v, 0)), breakdown };
    };

    const rank = (sector) => (ctx.bySector[sector] || [])
      .filter((a) => !blockedBy(a))
      .map((a) => ({ asset: a, ...score(a) }))
      .sort((x, y) => y.total - x.total);

    let sector = slot.sector;
    let ranked = sector ? rank(sector) : [];
    let fallbackFrom = null;
    if (!ranked.length) {
      for (const alt of [...ctx.active].sort((a, b) => a.priority - b.priority)) {
        if (alt.slug === sector) continue;
        ranked = rank(alt.slug);
        if (ranked.length) { fallbackFrom = sector; sector = alt.slug; break; }
      }
    }

    const candidates = ranked.slice(0, settings.candidatesPerSlot || 5);
    const pref = preferences[slot.slotId] || null;
    const preferred = pref?.assetId ? ranked.find((c) => c.asset.id === pref.assetId) : null;
    const declined = Boolean(pref?.declined) && candidates.length > 0;
    const winner = declined ? null : preferred || candidates[0];
    const curatorNote = pref?.reason ? String(pref.reason).slice(0, 400) : null;
    const candidateView = candidates.map((c) => ({
      assetId: c.asset.id, filename: c.asset.filename, songKey: songKeyOf(c.asset), contentGroup: c.asset.contentGroup || null,
      title: c.asset.title || null, notes: c.asset.creativeNotes ? String(c.asset.creativeNotes).slice(0, 300) : null,
      tags: tagsOf(c.asset).slice(0, 25), synthetic: isSynthetic(c.asset, settings), score: c.total, breakdown: c.breakdown
    }));

    if (!winner) {
      const reason = declined
        ? `Curator declined every candidate: ${pref.gap || curatorNote || "no reason given"}`
        : `No ${slot.sector || "eligible"} clip passed pool and cooldown rules`;
      gaps.push({ slotId: slot.slotId, destination: slot.destination, ymd: slot.ymd, sector: slot.sector, reason });
      results.push({ ...slot, status: "gap", gap: reason, selectedBy: declined ? "curator" : "rules", candidates: candidateView });
      continue;
    }

    let pick = winner;
    // A carousel shows ONE product (Dean 2026-11-07): the lead plus its own slide set, else more images of the same
    // product. Only a non-product lead may be joined by other (non-product) images of its pillar. If the chosen lead
    // cannot fill the minimum on its own, the next-ranked candidate that can becomes the lead.
    let slideIds = null;
    let carouselFill = null;
    const range = slideRange(settings, slot.destination, String(slot.placement).toLowerCase());
    if (range) {
      const target = range.min + Math.floor((jitter(slot.slotId, "slides") / 3) * (range.max - range.min + 1));
      const dayPool = ctx.pool.filter((a) => eligibleOn(a, slot.ymd));
      const sectorImages = rank(sector).map((c) => c.asset);
      const build = (lead) => {
        const { how, mates } = carouselMates(lead, dayPool, sectorImages);
        // A slide set or a product's own images are used whole (up to the max); a generic mix uses the varied target.
        // Never the same picture twice (Dean 2026-11-07: SolarMeister carousels repeated zahlen-film.jpg).
        const size = how === "generic" ? Math.min(range.max, target) : range.max;
        return { how, ids: uniquePictures([lead, ...mates]).map((a) => a.id).slice(0, size) };
      };
      let built = build(pick.asset);
      if (built.ids.length < range.min) {
        for (const c of ranked) {
          if (c === pick) continue;
          const alt = build(c.asset);
          if (alt.ids.length >= range.min) { pick = c; built = alt; break; }
        }
      }
      if (built.ids.length < range.min) {
        const reason = `Not enough ${sector} images for a carousel: it needs at least ${range.min}, and a product carousel only uses that product's own images`;
        gaps.push({ slotId: slot.slotId, destination: slot.destination, ymd: slot.ymd, sector: slot.sector, reason });
        results.push({ ...slot, status: "gap", gap: reason, selectedBy: "rules", candidates: candidateView });
        continue;
      }
      slideIds = built.ids;
      carouselFill = built.how;
    }
    const asset = pick.asset;
    const song = songKeyOf(asset);
    for (const id of slideIds || [asset.id]) {
      const a = assetById.get(id);
      planned.push({ socialAccountId: slot.socialAccountId, placement: slot.placement, assetId: id, songKey: songKeyOf(a),
        shopifyProductId: a.shopifyProductId || null, contentGroup: a.contentGroup || null, at: slot.scheduledFor });
    }
    if (fallbackFrom) gaps.push({ slotId: slot.slotId, destination: slot.destination, ymd: slot.ymd, sector: fallbackFrom,
      reason: `No ${fallbackFrom} clip available; filled with ${sector}` });

    // The curator's pick only counts as chosen if it is still the lead after the carousel check.
    const curatorPick = preferred && pick === preferred ? preferred : null;
    const curated = curatorPick && curatorPick !== candidates[0];
    const overridden = Boolean(pref?.assetId) && !curatorPick;
    results.push({
      ...slot,
      sector,
      sectorFallbackFrom: fallbackFrom,
      status: "planned",
      assetId: asset.id,
      slideIds,
      filename: asset.filename,
      songKey: song,
      contentGroup: asset.contentGroup || null,
      synthetic: isSynthetic(asset, settings),
      selectedBy: curatorPick ? "curator" : "rules",
      curatorReason: curatorPick ? curatorNote : null,
      curatorOverridden: overridden,
      score: pick.total,
      breakdown: pick.breakdown,
      ...(carouselFill ? { carouselFill } : {}),
      reason: [
        `${sector}${slot.exploration ? " exploration" : ""} slot`,
        song ? `song ${song}` : "no song tag",
        asset.contentGroup ? `from ${asset.contentGroup}` : null,
        curated ? `curator pick over rules #1 (${candidates[0].asset.filename})` : `rules score ${pick.total}`,
        carouselFill ? `carousel: ${carouselFill === "set" ? "its own slide set" : carouselFill === "product" ? "same product" : "pillar images"}` : null,
        pick !== winner && !curatorPick ? `lead moved to ${asset.filename}: the first pick had too few slides of its own product` : null,
        overridden ? "curator pick broke a rule; rules #1 used" : null,
        fallbackFrom ? `(${fallbackFrom} had no eligible clip)` : null
      ].filter(Boolean).join("; "),
      candidates: candidateView
    });
  }

  const summary = perAccount.map(({ account, pool, active }) => {
    const mine = results.filter((r) => r.socialAccountId === account.socialAccountId);
    const count = (key) => mine.reduce((m, r) => { if (r[key]) m[r[key]] = (m[r[key]] || 0) + 1; return m; }, {});
    return {
      socialAccountId: account.socialAccountId, destination: account.destination, placement: account.placement,
      poolSize: pool.length, activeSectors: active.map((s) => s.slug), slots: mine.length,
      planned: mine.filter((r) => r.status === "planned").length, gaps: mine.filter((r) => r.status === "gap").length,
      bySector: count("sector"), distinctSongs: new Set(mine.map((r) => r.songKey).filter(Boolean)).size,
      exploration: mine.filter((r) => r.exploration).length, synthetic: mine.filter((r) => r.synthetic).length
    };
  });

  return {
    plannerVersion: PLANNER_VERSION,
    weekStart,
    weekEnd: addDaysToYmd(weekStart, 6),
    slots: results,
    gaps,
    sectorsWaitingForContent: [...sectorsWaiting].filter((slug) => !perAccount.some((p) => p.active.some((s) => s.slug === slug))),
    summary,
    assetsConsidered: assetById.size
  };
}
