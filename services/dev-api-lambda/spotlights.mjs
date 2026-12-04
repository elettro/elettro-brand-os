/**
 * Spotlights (Dean, 2026-12-04): promote one finished video across every connected network, written and approved by
 * hand like the Holidays drafts. The first one is the MultiCam explainer. Routed through POST /planner/review.
 *
 *   spotlight-list     the brand's drafts for one spotlight, grouped in rounds, with the video, the start date and,
 *                      for approved drafts, where and when they were scheduled
 *   spotlight-edit     rewrite a draft's caption and hashtags
 *   spotlight-skip     skip (or bring back) a draft
 *   spotlight-date     move the start date (round 1 day); approved drafts keep their times
 *   spotlight-approve  one approved ScheduledPost per draft, on the brand's connected account for that network
 *
 * Rounds (a draft's `day` is days after the start date):
 *   day 0  the video itself, native, on every video network (Reels, Shorts, video posts). Captions carry no URL.
 *   day 2  link posts to the video's own page (placement "songlink": the workers already send a link card from
 *          scoreBreakdown.songLink). Facebook, Threads, LinkedIn, Bluesky, Mastodon only: never X (Dean's no-URL rule)
 *          and never Instagram (no link posts).
 *   day 7  "in case you missed it": the video again on the feed networks where a re-share is normal.
 * TikTok is left out until its app review passes (an approved post would sit unpublished); Snapchat likewise.
 *
 * The video is a library asset found by filename (`video.match`), in the brand itself or else in `sourceBrand`, so
 * one upload to the Elettro library serves the Dean Palermo brand too. Drafts live in
 * Brand.settings.spotlights.<key> = { date, drafts } once anything is changed; until then they come from this file.
 */
import { localDateTimeToUtc, ymdInTimeZone, addDaysToYmd } from "./planner-v2.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

// Caption limits (body only; the workers add the hashtags and trim to the network's own limit).
export const SPOTLIGHT_CAPTION_MAX = { x: 230, bluesky: 260, threads: 480, mastodon: 440 };
const CAPTION_DEFAULT_MAX = 2000;

const MC_TAGS = ["MultiCam", "ElettroOS", "VideoProduction", "BehindTheScenes", "ContentCreation"];
const MC_LINK = {
  url: "https://elettro.com/multi-cam/test-2-explaining-multi-cam/",
  title: "Elettro MultiCam: three devices, one take, one edit",
  description: "Two phones and an iPad, uploaded through one QR code and cut by Elettro OS. Every phone in the room, one multi-cam video.",
  imageUrl: "https://elettro.com/multi-cam/test-2-explaining-multi-cam/og-card.jpg"
};

/**
 * One copy set per brand. `video` = round 1 (per network, `default` for the rest), `link` = round 2, `again` = round 3.
 * No URL in any caption. No year.
 */
const MC_COPY = {
  elettro: {
    video: {
      default: "Three devices. One take. One edit. 🎬\n\nThis is Elettro MultiCam: everyone films on their own phone, scans one QR code and uploads. Elettro OS lines up every angle by sound and cuts the multi-cam video.\n\nNo app, no cables, no camera crew. Every phone in the room becomes a camera.",
      x: "Three devices. One take. One edit.\n\nEveryone films on their own phone, scans one QR code and uploads. Elettro OS cuts the multi-cam video. 🎬",
      bluesky: "Three devices. One take. One edit. 🎬\n\nEveryone films on their own phone, scans one QR code and uploads. Elettro OS lines up the angles by sound and cuts the multi-cam video.",
      linkedin: "Our first Elettro MultiCam explainer, made with MultiCam itself.\n\nTwo phones and an iPad on one take. Each device uploaded through a single QR code, Elettro OS lined up the angles by sound, picked the best take and cut this vertical edit.\n\nBands, live shows, race teams and events already have a room full of cameras. MultiCam turns them into one video.",
      youtube: "Three devices, one take, one edit. Everyone films on their own phone, scans one QR code and uploads, and Elettro OS cuts the multi-cam video. No app, no cables, no camera crew.",
      pinterest: "Elettro MultiCam: every phone in the room, one multi-cam video. Two phones and an iPad, one QR code, one edit by Elettro OS."
    },
    link: {
      default: "How we made our first MultiCam video: the cameras, the upload, and the full edit list, second by second. Watch it and see how it was cut.",
      linkedin: "How the first Elettro MultiCam video was made: three devices, one QR code upload, audio sync and the full edit list, second by second.\n\nWatch it and see how every cut was chosen.",
      bluesky: "How we made our first MultiCam video: the cameras, the upload and the full edit list, second by second."
    },
    again: {
      default: "In case you missed it: three devices, one take, one Elettro MultiCam edit. Every phone in the room becomes a camera. 🎬",
      linkedin: "In case you missed it: our first Elettro MultiCam explainer. Two phones and an iPad, one QR code, one edit by Elettro OS. If your band, show or event already has a room full of phones, this is for you."
    }
  },
  deanpalermo: {
    video: {
      default: "I made my first MultiCam video. 🎬\n\nTwo phones in hand, an iPad across the porch, one take. Every angle went up through one QR code and Elettro OS cut it.\n\nThis is how I want every band, show and event filmed: the phones are already in the room.",
      x: "I made my first MultiCam video. 🎬\n\nTwo phones, an iPad, one take, one QR code upload. Elettro OS cut it.",
      bluesky: "I made my first MultiCam video. 🎬\n\nTwo phones in hand, an iPad across the porch, one take. Every angle went up through one QR code and Elettro OS cut it.",
      linkedin: "I made my first MultiCam explainer, and I made it with MultiCam.\n\nTwo phones in hand and an iPad for the wide shot. Each one uploaded through a single QR code; Elettro OS synced the angles by sound, found the best take and cut it.\n\nEvery band, show and event already has a room full of cameras. That is the idea behind Elettro MultiCam.",
      youtube: "My first MultiCam video: two phones, an iPad, one take. Every angle uploaded through one QR code and Elettro OS cut it.",
      pinterest: "My first Elettro MultiCam video: two phones and an iPad, one QR code, one edit."
    },
    link: {
      default: "Here is how my first MultiCam video was made: the cameras, the upload and every cut, second by second.",
      linkedin: "Here is how my first MultiCam video was made: three devices, one QR code upload, audio sync and the full edit list, second by second."
    },
    again: {
      default: "In case you missed it: my first MultiCam video. Two phones, an iPad, one take, one edit. 🎬",
      linkedin: "In case you missed it: my first Elettro MultiCam explainer. Two phones and an iPad, one QR code, one edit."
    }
  }
};

// [destination, placement, round] in posting order. Link posts use placement "songlink" (the workers' link-card path).
const ROUNDS = [
  { round: "video", day: 0, label: "The video", items: [
    ["instagram", "reel"], ["facebook", "reel"], ["youtube", "short"], ["linkedin", "post"], ["threads", "post"],
    ["x", "video"], ["bluesky", "video"], ["mastodon", "video"], ["pinterest", "video"]] },
  { round: "link", day: 2, label: "Link posts to the video page", items: [
    ["facebook", "songlink"], ["linkedin", "songlink"], ["threads", "songlink"], ["bluesky", "songlink"], ["mastodon", "songlink"]] },
  { round: "again", day: 7, label: "In case you missed it", items: [
    ["facebook", "post"], ["threads", "post"], ["x", "video"], ["bluesky", "video"], ["mastodon", "video"], ["linkedin", "post"]] }
];
export const SPOTLIGHT_ROUNDS = ROUNDS.map(({ round, day, label }) => ({ round, day, label }));
const LINK_FORBIDDEN = new Set(["x", "instagram"]);

export const SPOTLIGHTS = {
  "multicam-explainer": {
    name: "MultiCam explainer", brands: ["elettro", "deanpalermo"], sourceBrand: "elettro",
    video: { match: "%multicam%explain%", suggested: "elettro_multicam_explainer_9x16.mp4" },
    title: { elettro: "Elettro MultiCam: three devices, one take, one edit", deanpalermo: "My first MultiCam video: three devices, one edit" },
    link: MC_LINK, copy: MC_COPY, hashtags: MC_TAGS
  }
};

const known = (key) => (Object.prototype.hasOwnProperty.call(SPOTLIGHTS, key) ? SPOTLIGHTS[key] : null);
const bad = (error, code = 400) => ({ code, body: { ok: false, error } });

export function seedSpotlightDrafts(key, slug) {
  const s = known(key);
  if (!s || !s.brands.includes(slug)) return [];
  const copy = s.copy[slug] || s.copy[s.sourceBrand];
  const drafts = [];
  for (const r of ROUNDS) {
    for (const [destination, placement] of r.items) {
      if (r.round === "link" && LINK_FORBIDDEN.has(destination)) continue;
      const set = copy[r.round] || {};
      drafts.push({
        id: `${r.round}-${destination}`, round: r.round, day: r.day, destination, placement, status: "draft",
        caption: set[destination] || set.default, hashtags: s.hashtags.slice(0, destination === "x" || destination === "threads" || destination === "bluesky" ? 1 : 3),
        postIds: []
      });
    }
  }
  return drafts;
}

/** Default start date: tomorrow in the brand's time zone. */
export function spotlightDefaultDate(now, timeZone) {
  return addDaysToYmd(ymdInTimeZone(now, timeZone), 1);
}

/**
 * Post times for one round's drafts on one day: from 10:00 local (or 25 minutes from now when the day is today),
 * 13 minutes apart, never on a :00/:15/:30/:45 minute. A day already over is moved to "soon".
 */
export function spotlightTimes(ymd, timeZone, now, count, startAt = "10:00") {
  const today = ymdInTimeZone(now, timeZone);
  const dayStart = localDateTimeToUtc(ymd, startAt, timeZone).getTime();
  const soon = now.getTime() + 25 * 60000;
  const base = ymd <= today ? Math.max(soon, ymd === today ? dayStart : soon) : dayStart;
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(Math.floor((base + i * 13 * 60000) / 60000) * 60000);
    if (d.getUTCMinutes() % 15 === 0) d.setUTCMinutes(d.getUTCMinutes() + 4);
    return d;
  });
}

export function captionLimit(destination) { return SPOTLIGHT_CAPTION_MAX[destination] || CAPTION_DEFAULT_MAX; }


/** The spotlight's video: the brand's own match first, else the source brand's. Newest first. */
async function findVideo(client, brand, s) {
  return (await client.query(
    `SELECT a."id", a."filename", a."kind", COALESCE(a."sourcePath", a."sourceUrl") AS "sourcePath", a."title", a."durationMs"
       FROM "Asset" a JOIN "Brand" b ON b."id" = a."brandId"
      WHERE (a."brandId" = $1 OR b."slug" = $2) AND a."kind" = 'video' AND a."filename" ILIKE $3
        AND a."approvalStatus" = 'approved' AND a."ingestStatus" IN ('raw','needs_metadata','ready') AND a."retiredAt" IS NULL
      ORDER BY (a."brandId" = $1) DESC, a."createdAt" DESC LIMIT 1`,
    [brand.id, s.sourceBrand, s.video.match])).rows[0] || null;
}

async function readState(client, brand, key, now) {
  const row = (await client.query('SELECT "settings"->\'spotlights\'->$2 AS s FROM "Brand" WHERE "id"=$1', [brand.id, key])).rows[0];
  const stored = row?.s || {};
  const tz = brand.timezone || "America/New_York";
  const drafts = Array.isArray(stored.drafts) && stored.drafts.length ? stored.drafts : seedSpotlightDrafts(key, brand.slug);
  const date = YMD.test(String(stored.date || "")) ? stored.date : spotlightDefaultDate(now, tz);
  return { drafts, date };
}
async function saveState(client, brand, key, state) {
  await client.query(
    `UPDATE "Brand" SET "settings" = jsonb_set(jsonb_set(COALESCE("settings",'{}'::jsonb), '{spotlights}', COALESCE("settings"->'spotlights','{}'::jsonb), true), ARRAY['spotlights',$2::text], $3::jsonb, true), "updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`,
    [brand.id, key, JSON.stringify({ date: state.date, drafts: state.drafts })]);
}
async function connectedAccounts(client, brand) {
  return (await client.query(
    `SELECT "id","destination","publishingMode","accountName" FROM "SocialAccount" WHERE "brandId"=$1 AND "status"='active' AND "externalAccountId" IS NOT NULL ORDER BY "destination","createdAt"`,
    [brand.id])).rows;
}
function forBrand(key, brand) {
  const s = known(key);
  if (!s) return { error: bad("Unknown spotlight") };
  if (!s.brands.includes(brand.slug)) return { error: bad("This brand has no drafts for this spotlight") };
  return { s };
}

export async function spotlightList(client, brand, body, now = new Date()) {
  const key = String(body.key || "");
  const { s, error } = forBrand(key, brand);
  if (error) return error;
  const tz = brand.timezone || "America/New_York";
  const state = await readState(client, brand, key, now);
  const video = await findVideo(client, brand, s);
  const accounts = await connectedAccounts(client, brand);
  const connected = new Set(accounts.map((a) => a.destination));
  const postIds = state.drafts.flatMap((d) => (d.postIds || []).filter((id) => UUID.test(String(id))));
  const posts = postIds.length ? (await client.query(
    `SELECT sp."id", sp."status", sp."scheduledFor", sa."destination", sa."accountName" FROM "ScheduledPost" sp JOIN "SocialAccount" sa ON sa."id"=sp."socialAccountId" WHERE sp."brandId"=$1 AND sp."id" = ANY($2::uuid[]) ORDER BY sp."scheduledFor"`,
    [brand.id, postIds])).rows : [];
  const postById = new Map(posts.map((p) => [p.id, p]));
  return {
    code: 200, body: {
      ok: true, brand: brand.slug, spotlight: key, name: s.name, date: state.date, timeZone: tz,
      video: video ? { id: video.id, filename: video.filename, kind: video.kind, sourcePath: video.sourcePath, title: video.title, durationMs: video.durationMs } : null,
      videoHint: s.video.suggested, link: s.link, rounds: SPOTLIGHT_ROUNDS,
      drafts: state.drafts.map((d) => ({
        id: d.id, round: d.round, day: d.day, destination: d.destination, placement: d.placement, status: d.status,
        caption: d.caption, hashtags: d.hashtags || [], captionMax: captionLimit(d.destination),
        connected: connected.has(d.destination), postDate: addDaysToYmd(state.date, d.day || 0),
        posts: (d.postIds || []).map((id) => postById.get(id)).filter(Boolean).map((p) => ({ id: p.id, status: p.status, destination: p.destination, accountName: p.accountName, scheduledFor: new Date(p.scheduledFor).toISOString() }))
      }))
    }
  };
}

async function mutate(client, brand, body, now, fn) {
  const key = String(body.key || "");
  const { error } = forBrand(key, brand);
  if (error) return error;
  const state = await readState(client, brand, key, now);
  const draft = state.drafts.find((d) => d.id === String(body.draftId || ""));
  if (!draft) return bad("Draft not found", 404);
  if (draft.status === "approved") return bad("This draft is already approved; change it on the Calendar", 409);
  const err = fn(draft);
  if (err) return err;
  await saveState(client, brand, key, state);
  return { code: 200, body: { ok: true } };
}

export const spotlightEdit = (client, brand, body, now = new Date()) => mutate(client, brand, body, now, (d) => {
  const caption = String(body.caption ?? "").trim();
  const max = captionLimit(d.destination);
  if (!caption || caption.length > max) return bad(`A caption needs 1-${max} characters on this network`);
  if (/https?:\/\/|\bwww\./i.test(caption)) return bad("No links in the caption: link posts carry the link as a card, and X never gets one");
  d.caption = caption;
  d.hashtags = (Array.isArray(body.hashtags) ? body.hashtags : []).map((t) => String(t).replace(/^#*/, "").replace(/\s+/g, "").trim()).filter(Boolean).slice(0, 5);
  return null;
});

export const spotlightSkip = (client, brand, body, now = new Date()) => mutate(client, brand, body, now, (d) => { d.status = body.skipped === false ? "draft" : "skipped"; return null; });

export async function spotlightSetDate(client, brand, body, now = new Date()) {
  const key = String(body.key || "");
  const { error } = forBrand(key, brand);
  if (error) return error;
  const date = String(body.date || "");
  const tz = brand.timezone || "America/New_York";
  if (!YMD.test(date) || date < ymdInTimeZone(now, tz)) return bad("Pick today or a later date");
  const state = await readState(client, brand, key, now);
  state.date = date;
  await saveState(client, brand, key, state);
  return { code: 200, body: { ok: true, date } };
}

export async function spotlightApprove(client, brand, body, now = new Date()) {
  const key = String(body.key || "");
  const { s, error } = forBrand(key, brand);
  if (error) return error;
  const tz = brand.timezone || "America/New_York";
  const state = await readState(client, brand, key, now);
  const wanted = new Set((Array.isArray(body.draftIds) ? body.draftIds : []).map(String));
  const video = await findVideo(client, brand, s);
  if (!video) return bad(`Add the video to the library first (for example ${s.video.suggested}) and approve it`, 409);
  const accounts = await connectedAccounts(client, brand);
  const accountFor = new Map();
  for (const a of accounts) if (!accountFor.has(a.destination)) accountFor.set(a.destination, a);
  const targets = state.drafts.filter((d) => wanted.has(d.id) && d.status === "draft" && accountFor.has(d.destination));
  if (!targets.length) return bad("Nothing to approve: pick drafts on connected networks that are not skipped or already approved", 409);
  // Times per day: every draft of that day (already approved ones too) keeps its place in the order, so a second
  // approval never lands on top of the first.
  const byDay = new Map();
  for (const d of state.drafts) {
    const day = addDaysToYmd(state.date, d.day || 0);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(d.id);
  }
  const timesFor = new Map([...byDay].map(([day, ids]) => [day, spotlightTimes(day, tz, now, ids.length)]));
  let created = 0;
  for (const d of targets) {
    const a = accountFor.get(d.destination);
    const day = addDaysToYmd(state.date, d.day || 0);
    const when = timesFor.get(day)[byDay.get(day).indexOf(d.id)];
    const isLink = d.placement === "songlink";
    const title = (s.title[brand.slug] || s.title[s.sourceBrand] || s.name).slice(0, 100);
    const breakdown = {
      spotlight: key, draftId: d.id, round: d.round, manual: true,
      copy: { primaryLink: isLink || d.destination === "pinterest" ? s.link.url : null },
      ...(isLink ? { songLink: { url: s.link.url, title: s.link.title, description: s.link.description, imageUrl: s.link.imageUrl } } : {})
    };
    const r = await client.query(
      `INSERT INTO "ScheduledPost" ("brandId","socialAccountId","assetId","placement","scheduledFor","status","selectionReason","scoreBreakdown","publishingMode","generatedTitle","generatedCaption","generatedHashtags","updatedAt")
       VALUES ($1,$2,$3,$4,$5,'approved',$6,$7::jsonb,$8,$9,$10,$11,CURRENT_TIMESTAMP) RETURNING "id"`,
      [brand.id, a.id, video.id, d.placement, when.toISOString(), `Spotlight: ${s.name}`, JSON.stringify(breakdown),
       a.publishingMode || "auto", d.destination === "youtube" || d.destination === "pinterest" ? title : null, d.caption, d.hashtags || []]);
    d.status = "approved"; d.postIds = [r.rows[0].id]; created++;
  }
  await saveState(client, brand, key, state);
  return { code: 200, body: { ok: true, approved: created, posts: created, date: state.date } };
}
