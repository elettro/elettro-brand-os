// Database wiring for Planner V2. IAM-only actions (see index.mjs):
//   configure-planner-brand  write Brand.settings.planner + SocialAccount/CadenceRule rows
//   plan-week                preview (default) or apply a Mon–Sun plan as ScheduledPost rows
//   approve-week             flip a week's planned posts to approved in one action
//   plan-month/approve-month the same for 4 consecutive weeks (Stashbox's approval unit)
import { planWeek, resolvePlannerSettings, songKeyOf, isSongLinkPlacement, songLinkAssets, SONG_LINK_ID_PREFIX, nextWeekStart, ymdInTimeZone, addDaysToYmd, localDateTimeToUtc, PLANNER_VERSION } from "./planner-v2.mjs";
import { curateWeek, bedrockInvoke } from "./curator.mjs";
import { buildSongFacts, fetchRadioCatalog } from "./song-facts.mjs";
import { writeWeekCopy } from "./copywriter.mjs";
import { fineTuningOverrides } from "./fine-tuning.mjs";
import { fitsTiktok, stampOf, tiktokDefaultsOf } from "./tiktok-defaults.mjs";
import { PLANNABLE_DESTINATIONS, PUBLISHING_FORMATS, isPlannable, formatOf, formatForBrand } from "./publishing-formats.mjs";
import { makeReporter, writeNetwork, continueChain } from "./plan-runs.mjs";

/** What the Review progress panel says about song link posts: planned, or why none could be (song list, Radio pages). */
export function songLinkSummary(plan, songFacts, catalogStatus) {
  const slots = (plan.slots || []).filter((s) => isSongLinkPlacement(s.placement));
  return {
    planned: slots.filter((s) => s.status === "planned").length,
    slots: slots.length,
    catalogSongs: catalogStatus?.songs || 0,
    catalogError: catalogStatus?.error ? String(catalogStatus.error).slice(0, 120) : null,
    linkableSongs: Object.values(songFacts || {}).filter((f) => f.shareUrl && f.artworkUrl).length
  };
}

// Stashbox Radio's public song list (the Stashbox planner seed's radioSongsUrl), used for song link posts of brands without their own source.
const DEFAULT_RADIO_SONGS_URL = "https://fmexmp5o52.execute-api.us-east-1.amazonaws.com/default/stashbox-radio-api-dev/radio/songs";

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const AI_CONCURRENCY = 3;
const HHMM = /^\d{2}:\d{2}$/;

export async function withClient(connectDatabase, json, label, fn) {
  let client;
  try {
    client = await connectDatabase();
    return await fn(client);
  } catch (error) {
    console.error(`[${label}] failed`, error);
    return json(500, { ok: false, error: error instanceof Error ? error.message : `Unknown ${label} error` });
  } finally {
    if (client) { try { await client.end(); } catch {} }
  }
}

export async function loadBrand(client, brandSlug) {
  const result = await client.query(
    'SELECT "id","slug","timezone","settings" FROM "Brand" WHERE "slug" = $1 AND "status" = \'active\' LIMIT 1', [brandSlug]);
  return result.rows[0] || null;
}

export function weekWindow(brand, weekStartInput, weeks = 1) {
  const timeZone = brand.timezone || "America/New_York";
  const weekStart = YMD.test(String(weekStartInput || "")) ? weekStartInput : nextWeekStart(ymdInTimeZone(new Date(), timeZone));
  return {
    timeZone,
    weekStart,
    from: localDateTimeToUtc(weekStart, "00:00", timeZone),
    to: localDateTimeToUtc(addDaysToYmd(weekStart, 7 * weeks), "00:00", timeZone)
  };
}

const MAX_WEEKS = 4;
const weeksOf = (event) => Math.min(MAX_WEEKS, Math.max(1, Math.floor(Number(event.weeks) || 1)));

export async function configurePlannerBrand(event, connectDatabase, json) {
  const brandSlug = String(event.brandSlug || "").trim();
  const settings = event.settings;
  const accounts = Array.isArray(event.accounts) ? event.accounts : [];
  if (!brandSlug || !settings || typeof settings !== "object" || !Array.isArray(settings.sectors)) {
    return json(400, { ok: false, error: "brandSlug and settings (with sectors) are required" });
  }
  for (const a of accounts) {
    if (!a.destination || !a.accountName || !a.placement || !(Number(a.postsPerWeek) >= 0) ||
        (a.preferredStartTime && !HHMM.test(a.preferredStartTime)) || (a.preferredEndTime && !HHMM.test(a.preferredEndTime))) {
      return json(400, { ok: false, error: "Each account needs destination, accountName, placement, postsPerWeek and HH:MM times" });
    }
  }
  return withClient(connectDatabase, json, "configure-planner-brand", async (client) => {
    const brand = await loadBrand(client, brandSlug);
    if (!brand) return json(404, { ok: false, error: "Active brand not found" });
    await client.query("BEGIN");
    try {
      await client.query(
        `UPDATE "Brand" SET "settings" = jsonb_set(COALESCE("settings", '{}'::jsonb), '{planner}', $2::jsonb, true),
                "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`, [brand.id, JSON.stringify(settings)]);
      const configured = [];
      for (const a of accounts) {
        const destination = String(a.destination).toLowerCase();
        const mode = a.publishingMode || "approval";
        let account = (await client.query(
          'SELECT "id" FROM "SocialAccount" WHERE "brandId" = $1 AND "destination" = $2 AND "accountName" = $3 LIMIT 1',
          [brand.id, destination, a.accountName])).rows[0];
        if (account) {
          await client.query(
            `UPDATE "SocialAccount" SET "publishingMode" = $2, "timezone" = $3, "status" = 'active', "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`,
            [account.id, mode, brand.timezone || "America/New_York"]);
        } else {
          account = (await client.query(
            `INSERT INTO "SocialAccount" ("brandId","destination","accountName","publishingMode","timezone","status","updatedAt")
             VALUES ($1,$2,$3,$4,$5,'active',CURRENT_TIMESTAMP) RETURNING "id"`,
            [brand.id, destination, a.accountName, mode, brand.timezone || "America/New_York"])).rows[0];
        }
        const rule = (await client.query(
          'SELECT "id" FROM "CadenceRule" WHERE "socialAccountId" = $1 AND "placement" = $2 LIMIT 1', [account.id, a.placement])).rows[0];
        const values = [Number(a.postsPerWeek), Array.isArray(a.preferredDays) ? a.preferredDays : [], a.preferredStartTime || "12:00", a.preferredEndTime || null];
        if (rule) {
          await client.query(
            `UPDATE "CadenceRule" SET "postsPerWeek" = $2, "preferredDays" = $3, "preferredStartTime" = $4, "preferredEndTime" = $5,
                    "active" = TRUE, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`, [rule.id, ...values]);
        } else {
          await client.query(
            `INSERT INTO "CadenceRule" ("socialAccountId","placement","postsPerWeek","preferredDays","preferredStartTime","preferredEndTime","active","updatedAt")
             VALUES ($1,$2,$3,$4,$5,$6,TRUE,CURRENT_TIMESTAMP)`, [account.id, a.placement, ...values]);
        }
        configured.push({ socialAccountId: account.id, destination, accountName: a.accountName, placement: a.placement, postsPerWeek: values[0] });
      }
      // The seed is the whole cadence: rules it no longer lists (an old "shorts" placement, say) stop planning.
      if (accounts.length) {
        await client.query(
          `UPDATE "CadenceRule" cr SET "active" = FALSE, "updatedAt" = CURRENT_TIMESTAMP
           FROM "SocialAccount" sa
           WHERE sa."id" = cr."socialAccountId" AND sa."brandId" = $1 AND cr."active" = TRUE
             AND NOT ((cr."socialAccountId"::text || ':' || cr."placement") = ANY($2::text[]))`,
          [brand.id, configured.map((c) => `${c.socialAccountId}:${c.placement}`)]);
      }
      await client.query("COMMIT");
      return json(200, { ok: true, brandSlug, settingsVersion: settings.version ?? null, accounts: configured });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

// Slots this close to now (or earlier) are left out: the week may already be under way.
const PAST_SLOT_LEAD_MS = 15 * 60000;

/**
 * plan-week. With `runId` (set by startPlanRun in plan-runs.mjs, one network per call) it also reports its steps to the
 * Review page's planning status and marks the network failed if planning fails.
 */
export async function runPlanWeek(event, connectDatabase, json, opts = {}) {
  if (!event?.runId) return planWeekInner(event, connectDatabase, json, opts);
  const raw = (status, body) => ({ status, body });
  const result = await planWeekInner(event, connectDatabase, raw, opts);
  if (result.status !== 200) {
    let client;
    try {
      client = await connectDatabase();
      await writeNetwork(client, { brandSlug: String(event.brandSlug || ""), weekStart: event.weekStart, runId: String(event.runId), destination: String(event.destinations?.[0] || "") },
        { state: "failed", error: String(result.body?.error || "Planning failed").slice(0, 200), updatedAt: new Date().toISOString() });
    } catch (error) { console.error("[plan-week] could not record failure", error?.message); }
    finally { if (client) { try { await client.end(); } catch {} } }
  }
  // Next network of the run (plan-runs.mjs), whatever happened to this one.
  await continueChain(event, opts.invokeNext);
  return json(result.status, result.body);
}

async function planWeekInner(event, connectDatabase, json, { modelId = process.env.EPE_BEDROCK_CURATOR_MODEL_ID, now = new Date() } = {}) {
  const brandSlug = String(event.brandSlug || "").trim();
  const apply = event.mode === "apply";
  if (!brandSlug) return json(400, { ok: false, error: "brandSlug is required" });
  // Optional scope (the Review page plans only instagram + facebook); other destinations' posts stay untouched.
  const destinations = Array.isArray(event.destinations) && event.destinations.length ? event.destinations.map((d) => String(d).toLowerCase()) : null;

  return withClient(connectDatabase, json, "plan-week", async (client) => {
    const brand = await loadBrand(client, brandSlug);
    if (!brand) return json(404, { ok: false, error: "Active brand not found" });
    const settings = resolvePlannerSettings(brand.settings);
    if (!settings.sectors.length) return json(409, { ok: false, error: "Brand has no planner settings; run configure-planner-brand first" });
    const { timeZone, weekStart, from, to } = weekWindow(brand, event.weekStart);
    // Live status for Review (only for a run started by startPlanRun: one network, applied).
    const report = event.runId && apply && destinations?.length === 1
      ? makeReporter(client, { brandId: brand.id, weekStart, runId: String(event.runId), destination: destinations[0] }) : null;
    if (report) report.step("loading");
    // In a week that has started, only slots from here on are planned or replaced.
    const notBefore = new Date(Math.max(new Date(from).getTime(), new Date(now).getTime() + PAST_SLOT_LEAD_MS));

    const accounts = (await client.query(
      `SELECT sa."id" AS "socialAccountId", sa."destination", sa."accountName", sa."publishingMode", sa."timezone",
              cr."id" AS "cadenceRuleId", cr."placement", cr."postsPerWeek", cr."preferredDays", cr."preferredStartTime", cr."preferredEndTime"
       FROM "CadenceRule" cr JOIN "SocialAccount" sa ON sa."id" = cr."socialAccountId"
       WHERE sa."brandId" = $1 AND sa."status" = 'active' AND cr."active" = TRUE AND cr."postsPerWeek" > 0
         AND sa."externalAccountId" IS NOT NULL
         AND ($2::text[] IS NULL OR sa."destination" = ANY($2::text[]))
       ORDER BY sa."destination", cr."placement"`, [brand.id, destinations])).rows
      // A network with no plannable format yet (X, Google Business, Reddit) keeps its settings but gets no posts.
      .filter((a) => PLANNABLE_DESTINATIONS.includes(a.destination))
      // Song link posts only where the format is planned for this brand (not Instagram or X, only SONG_LINK_BRANDS).
      .filter((a) => !isSongLinkPlacement(a.placement) || (isPlannable(formatOf(a.destination, a.placement)) && formatForBrand(formatOf(a.destination, a.placement), brand.slug)));
    if (!accounts.length) {
      // A one-network run (Review/tick plan each network separately) for a network set to 0 posts per day: nothing to
      // plan, but its leftover unapproved planned posts still go, as they did when the whole brand was one run.
      if (report && event.replacePlanned === true) {
        const handWritten = PUBLISHING_FORMATS.filter((f) => !isPlannable(f)).map((f) => `${f.destination}:${f.placement}`);
        const removed = (await client.query(
          `DELETE FROM "ScheduledPost" sp USING "SocialAccount" sa
           WHERE sa."id" = sp."socialAccountId" AND sp."brandId" = $1 AND sp."status" = 'planned' AND sp."scheduledFor" >= $2 AND sp."scheduledFor" < $3
             AND sa."destination" = ANY($4::text[]) AND sa."destination" = ANY($5::text[]) AND (sa."destination" || ':' || sp."placement") <> ALL($6::text[])`,
          [brand.id, notBefore, to, destinations, PLANNABLE_DESTINATIONS, handWritten])).rowCount;
        await report.done({ posts: 0, ai: 0, template: 0, gaps: 0, skipped: "no posts per day set" });
        await report.flush();
        return json(200, { ok: true, mode: "apply", brand: brand.slug, weekStart, removedPlanned: removed, inserted: 0, skipped: "no posts per day set" });
      }
      return json(409, { ok: false, error: "No active social accounts with cadence rules" });
    }

    const assets = (await client.query(
      `SELECT "id","filename","kind","aspectRatioLabel","durationMs","tags","title","topic","contentGroup","creativeFamily",
              "creativeNotes","priority","eligibilityType","eligibleFrom","eligibleUntil","annualFromMmdd","annualUntilMmdd",
              "allowedDestinations","excludedDestinations","shopifyProductId","createdAt","sourcePath","fileSizeBytes"
       FROM "Asset"
       WHERE "brandId" = $1 AND "approvalStatus" = 'approved' AND "ingestStatus" = 'ready' AND "retiredAt" IS NULL
         AND ("sourcePath" IS NOT NULL OR "sourceUrl" IS NOT NULL)`, [brand.id])).rows;

    // Everything that counts against cooldowns: published history plus posts already scheduled.
    // With replacePlanned, this week's still-unapproved posts are about to be replaced, so they don't count.
    const replacePlanned = apply && event.replacePlanned === true;
    const used = (await client.query(
      `SELECT pl."socialAccountId", pl."placement", pl."assetId", pl."publishedAt" AS "at", a."tags", a."contentGroup", a."shopifyProductId", a."filename"
       , lsp."scoreBreakdown"->'songLink'->>'songKey' AS "linkSongKey"
       FROM "PublicationLedger" pl JOIN "Asset" a ON a."id" = pl."assetId" LEFT JOIN "ScheduledPost" lsp ON lsp."id" = pl."scheduledPostId"
       WHERE pl."brandId" = $1 AND pl."publishedAt" >= $2::timestamp - INTERVAL '90 days'
       UNION ALL
       SELECT sp."socialAccountId", sp."placement", sp."assetId", sp."scheduledFor" AS "at", a."tags", a."contentGroup", a."shopifyProductId", a."filename"
       , sp."scoreBreakdown"->'songLink'->>'songKey' AS "linkSongKey"
       FROM "ScheduledPost" sp JOIN "Asset" a ON a."id" = sp."assetId"
       WHERE sp."brandId" = $1 AND sp."status" IN ('planned','approved','paused','queued','publishing','processing')
         AND sp."scheduledFor" >= $2::timestamp - INTERVAL '90 days' AND sp."scheduledFor" < $3::timestamp + INTERVAL '90 days'
         AND NOT ($4::boolean AND sp."status" = 'planned' AND sp."scheduledFor" >= $5 AND sp."scheduledFor" < $3)`,
      [brand.id, from, to, replacePlanned, notBefore])).rows;
    const uses = used.map((u) => ({ socialAccountId: u.socialAccountId, placement: u.placement, assetId: u.assetId, at: new Date(u.at).toISOString(),
      songKey: u.linkSongKey || songKeyOf(u), contentGroup: u.contentGroup, shopifyProductId: u.shopifyProductId, filename: u.filename }));
    // In a multi-week preview, the earlier weeks' picks exist only in memory; they count like scheduled posts.
    if (Array.isArray(event.priorUses)) uses.push(...event.priorUses);

    // Song records (titles, radio pages, streaming links) gate the radio/streaming sectors and feed captions.
    let catalogStatus = { songs: 0 };
    let catalog = [];
    // Song link posts need the catalog even on brands whose settings name no source (The Ras Box, Elettro): their songs are on Stashbox Radio too.
    const songsUrl = settings.sources?.radioSongsUrl || (accounts.some((a) => isSongLinkPlacement(a.placement)) ? DEFAULT_RADIO_SONGS_URL : null);
    if (songsUrl) {
      try {
        catalog = await fetchRadioCatalog(songsUrl);
        catalogStatus = { songs: catalog.length };
      } catch (error) {
        catalogStatus = { songs: 0, error: error instanceof Error ? error.message : String(error) };
      }
    }
    // Song link posts plan from the Radio songs themselves; their keys join the song facts.
    const songAssets = accounts.some((a) => isSongLinkPlacement(a.placement)) ? songLinkAssets(catalog, brand.slug, settings.sources?.songLinkArtists) : [];
    const songFacts = buildSongFacts([...assets, ...songAssets].map(songKeyOf).filter(Boolean), catalog, {
      radioBaseUrl: settings.sources?.radioBaseUrl, shareBaseUrl: settings.sources?.songShareBaseUrl || null, overrides: settings.sources?.songOverrides || {}
    });

    // planWeek marks past slots against `now`; without it, it read the real clock instead of the caller's.
    // What already went out today, per account and format: a replan tops today up to its daily count.
    const todayStart = localDateTimeToUtc(ymdInTimeZone(now, timeZone), "00:00", timeZone);
    const doneToday = Object.fromEntries((await client.query(
      `SELECT "socialAccountId", "placement", COUNT(*)::int AS n FROM "PublicationLedger"
       WHERE "brandId" = $1 AND "publishedAt" >= $2 AND "publishedAt" <= $3 GROUP BY 1, 2`,
      [brand.id, todayStart, now])).rows.map((r) => [`${r.socialAccountId}:${r.placement}`, r.n]));
    const input = { assets, accounts, settings, weekStart, timeZone, uses, songFacts, now, doneToday, songAssets };
    let plan = planWeek(input);
    let curator = { enabled: false, reason: !modelId ? "EPE_BEDROCK_CURATOR_MODEL_ID not set" : "disabled in settings or request" };
    if (modelId && settings.curator?.enabled !== false && event.curator !== false) {
      const recentByAccount = Object.fromEntries(accounts.map((a) => [a.socialAccountId, uses
        .filter((u) => u.socialAccountId === a.socialAccountId && new Date(u.at) < from)
        .sort((x, y) => y.at.localeCompare(x.at)).slice(0, 10)
        .map((u) => ({ at: u.at, filename: u.filename, song: u.songKey, contentGroup: u.contentGroup }))]));
      if (report) report.step("picking");
      const curated = await curateWeek({ plan, brandSlug, accounts, recentByAccount, modelId, intelligenceOverrides: fineTuningOverrides(brand) });
      plan = planWeek({ ...input, preferences: curated.preferences });
      curator = { enabled: true, modelId, runs: curated.runs };
    }

    // Existing posts in the week (not being replaced) keep their slot.
    const existing = (await client.query(
      `SELECT "socialAccountId","placement","scheduledFor" FROM "ScheduledPost"
       WHERE "brandId" = $1 AND "scheduledFor" >= $2 AND "scheduledFor" < $3
         -- paused and removed (Calendar) keep their slot: the planner must not put a new post there.
         AND "status" IN ('planned','approved','paused','removed','queued','publishing','processing','published')
         AND NOT ($4::boolean AND "status" = 'planned' AND "scheduledFor" >= $5)`, [brand.id, from, to, replacePlanned, notBefore])).rows;
    const occupied = (slot) => existing.some((e) => e.socialAccountId === slot.socialAccountId &&
      Math.abs(new Date(e.scheduledFor).getTime() - new Date(slot.scheduledFor).getTime()) < 30 * 60000);
    for (const slot of plan.slots) {
      if (new Date(slot.scheduledFor) < notBefore) slot.status = "past";
      else if (occupied(slot)) slot.status = "exists";
    }
    // Kept posts (approved, queued, published...) count toward their day's posts-per-day, so a replan
    // after a cadence change never stacks new posts on top of approved ones.
    const dayKey = (socialAccountId, placement, ymd) => `${socialAccountId}:${String(placement).toLowerCase()}:${ymd}`;
    const tzOf = new Map(accounts.map((a) => [a.socialAccountId, a.timezone || timeZone]));
    const kept = new Map();
    for (const e of existing) {
      if (!tzOf.has(e.socialAccountId)) continue;
      const key = dayKey(e.socialAccountId, e.placement, ymdInTimeZone(new Date(e.scheduledFor), tzOf.get(e.socialAccountId)));
      kept.set(key, (kept.get(key) || 0) + 1);
    }
    const target = new Map();
    for (const slot of plan.slots) {
      const key = dayKey(slot.socialAccountId, slot.placement, slot.ymd);
      target.set(key, (target.get(key) || 0) + 1);
    }
    const room = new Map([...target].map(([key, n]) => [key, Math.max(0, n - (kept.get(key) || 0))]));
    for (const slot of plan.slots) {
      if (slot.status !== "planned") continue;
      const key = dayKey(slot.socialAccountId, slot.placement, slot.ymd);
      if (room.get(key) > 0) room.set(key, room.get(key) - 1);
      else slot.status = "covered";
    }

    // Captions for every slot that will be written.
    const copyModel = settings.copy?.enabled === false || event.copyAi === false ? null : modelId;
    const recentCaptions = (await client.query(
      `SELECT "socialAccountId", COALESCE("generatedCaption","generatedTitle") AS "text" FROM "ScheduledPost"
       WHERE "brandId" = $1 AND "scheduledFor" < $2 AND COALESCE("generatedCaption","generatedTitle") IS NOT NULL
       ORDER BY "scheduledFor" DESC LIMIT 200`, [brand.id, from])).rows;
    const recentCaptionsByAccount = {};
    for (const r of recentCaptions.reverse()) (recentCaptionsByAccount[r.socialAccountId] = recentCaptionsByAccount[r.socialAccountId] || []).push(r.text);
    const copies = await writeWeekCopy({
      slots: plan.slots.filter((s) => s.status === "planned"), assetsById: new Map([...assets, ...songAssets].map((a) => [a.id, a])),
      songFacts, links: settings.links || {}, language: settings.language || "en", brandSlug, modelId: copyModel, invoke: copyModel ? bedrockInvoke : null,
      // At most AI_CONCURRENCY model calls at once: each is a Lambda run, and the account allows 10 in total.
      recentCaptionsByAccount, concurrency: copyModel ? Math.min(settings.copy?.concurrency || AI_CONCURRENCY, AI_CONCURRENCY) : (settings.copy?.concurrency || 6), promotionalMaxShare: { bluesky: 0.25, ...(settings.promotionalMaxShare || {}) },
      onProgress: report ? (done, total) => report.progress(done, total) : null,
      // The brand's Fine Tuning edits replace the packaged brand files (fine-tuning.mjs).
      intelligenceOverrides: fineTuningOverrides(brand)
    });
    const copyBySlot = new Map(copies.map((c) => [c.slotId, c.copy]));
    for (const slot of plan.slots) slot.copy = copyBySlot.get(slot.slotId) || null;

    const response = {
      ok: true, mode: apply ? "apply" : "preview", brand: brand.slug, weekStart, weekEnd: plan.weekEnd,
      plannerVersion: PLANNER_VERSION, eligibleAssets: assets.length, curator, radioCatalog: catalogStatus,
      copyWriter: { model: copyModel || null, ai: copies.filter((c) => c.copy.source === "ai").length,
        template: copies.filter((c) => c.copy.source === "template").length,
        blocked: copies.filter((c) => c.copy.status !== "ready").length },
      songsWithoutRadioPage: Object.values(songFacts).filter((f) => !f.inCatalog).map((f) => f.slug),
      summary: plan.summary, gaps: plan.gaps, sectorsWaitingForContent: plan.sectorsWaitingForContent,
      slots: plan.slots.map(({ candidates, ...s }) => ({ ...s, candidateIds: (candidates || []).map((c) => c.assetId) }))
    };
    if (!apply) return json(200, response);

    const runFor = (id) => (curator.runs || []).find((r) => r.socialAccountId === id) || null;
    if (report) await report.step("saving");
    await client.query("BEGIN");
    try {
      let removed = 0;
      if (replacePlanned) {
        // A replan replaces every unapproved planned post of the networks in scope, including a network that now has
        // no active cadence rule (set to 0 on Review): its leftover planned posts go too. Hand-written formats
        // (LinkedIn text/link/poll, Google Business updates, X) are never planned, so they are never removed here.
        const handWritten = PUBLISHING_FORMATS.filter((f) => !isPlannable(f)).map((f) => `${f.destination}:${f.placement}`);
        removed = (await client.query(
          `DELETE FROM "ScheduledPost" sp USING "SocialAccount" sa
           WHERE sa."id" = sp."socialAccountId" AND sp."brandId" = $1 AND sp."status" = 'planned' AND sp."scheduledFor" >= $2 AND sp."scheduledFor" < $3
             AND ($4::text[] IS NULL OR sa."destination" = ANY($4::text[])) AND sa."destination" = ANY($5::text[])
             AND (sa."destination" || ':' || sp."placement") <> ALL($6::text[])`,
          [brand.id, notBefore, to, destinations, PLANNABLE_DESTINATIONS, handWritten])).rowCount;
      }
      let inserted = 0;
      // A week the owner already approved (Review → Approve week) takes new posts as approved, except
      // posts whose caption isn't ready and TikTok posts of a brand without saved TikTok settings (or a clip too long for the account).
      const tiktokDefaults = tiktokDefaultsOf(brand);
      const durationOf = new Map(assets.map((a) => [a.id, a.durationMs]));
      const weekApproved = Array.isArray(brand.settings?.approvedWeeks) && brand.settings.approvedWeeks.includes(weekStart);
      const destinationOf = new Map(accounts.map((a) => [a.socialAccountId, a.destination]));
      // Every ScheduledPost needs an asset row. A song link post's record is a Radio song, so it carries the brand's newest
      // ready image as bookkeeping only (nothing from it is published: the workers send the song card and its artwork).
      const needsCarrier = plan.slots.some((sl) => sl.status === "planned" && String(sl.assetId).startsWith(SONG_LINK_ID_PREFIX));
      const carrierId = needsCarrier ? (await client.query(
        `SELECT "id" FROM "Asset" WHERE "brandId" = $1 AND "kind" = 'image' AND "approvalStatus" = 'approved' AND "ingestStatus" = 'ready'
           AND "retiredAt" IS NULL ORDER BY "createdAt" DESC LIMIT 1`, [brand.id])).rows[0]?.id || null : null;
      for (const slot of plan.slots.filter((s) => s.status === "planned")) {
        const songRecord = String(slot.assetId).startsWith(SONG_LINK_ID_PREFIX);
        if (songRecord && !carrierId) continue;
        const run = runFor(slot.socialAccountId);
        const copy = slot.copy?.status === "ready" ? slot.copy : null;
        const isTiktok = destinationOf.get(slot.socialAccountId) === "tiktok";
        const tiktok = isTiktok && weekApproved && copy && tiktokDefaults && fitsTiktok(tiktokDefaults, durationOf.get(slot.assetId)) ? stampOf(tiktokDefaults) : null;
        const status = weekApproved && copy && (!isTiktok || tiktok) ? "approved" : "planned";
        await client.query(
          `INSERT INTO "ScheduledPost" ("brandId","socialAccountId","assetId","placement","scheduledFor","status",
             "selectionReason","scoreBreakdown","publishingMode","generatedTitle","generatedCaption","generatedHashtags","updatedAt")
           VALUES ($1,$2,$3,$4,$5,$12,$6,$7::jsonb,$8,$9,$10,$11,CURRENT_TIMESTAMP)`,
          [brand.id, slot.socialAccountId, songRecord ? carrierId : slot.assetId, slot.placement, slot.scheduledFor,
           slot.curatorReason ? `${slot.curatorReason} (${slot.reason})` : slot.reason,
           JSON.stringify({
             plannerVersion: PLANNER_VERSION, weightsVersion: `v${settings.weights?.version || 1}`, weekStart, sector: slot.sector, sectorFallbackFrom: slot.sectorFallbackFrom,
             exploration: slot.exploration, timeTest: slot.timeTest || null, songKey: slot.songKey, syntheticDisclosure: slot.synthetic,
             selectedBy: slot.selectedBy, curatorOverridden: slot.curatorOverridden, score: slot.score, breakdown: slot.breakdown,
             candidateIds: (slot.candidates || []).map((c) => c.assetId),
             ...(slot.slideIds ? { slideIds: slot.slideIds } : {}),
             ...(tiktok ? { tiktok } : {}),
             // Song link posts: the card the worker attaches (url, title, description, artwork); the caption has no URL.
             ...(slot.copy?.songLink ? { songLink: slot.copy.songLink } : {}),
             curator: run && !run.error ? { modelId: run.modelId, intelligenceVersion: run.intelligenceVersion, files: run.intelligenceFiles } : null,
             copy: slot.copy ? {
               source: slot.copy.source, status: slot.copy.status, angle: slot.copy.angle || null, primaryLink: slot.copy.primaryLink || null,
               description: slot.copy.description || null, onScreenText: slot.copy.onScreenText || null,
               intelligenceVersion: slot.copy.intelligenceVersion || null, missing: slot.copy.missing || [],
               aiRejected: slot.copy.aiRejected || null, aiError: slot.copy.aiError || null
             } : null
           }),
           slot.publishingMode || "approval",
           copy?.title || null, copy?.caption || copy?.description || null, copy?.hashtags || [], status]);
        inserted += 1;
      }
      await client.query("COMMIT");
      if (report) {
        await report.done({ posts: inserted, ai: response.copyWriter.ai, template: response.copyWriter.template, gaps: (plan.gaps || []).length,
          ...(accounts.some((a) => isSongLinkPlacement(a.placement)) ? { songLinks: songLinkSummary(plan, songFacts, catalogStatus) } : {}) });
        await report.flush();
      }
      return json(200, { ...response, removedPlanned: removed, inserted });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

/**
 * Plan several consecutive weeks (the brand's approval unit, e.g. Stashbox reviews a month).
 * Weeks run in order; each one counts the earlier weeks' picks against cooldowns, from the
 * database in apply mode and from memory in preview mode.
 */
export async function runPlanWeeks(event, connectDatabase, json, options) {
  const weeks = weeksOf(event);
  const raw = (status, body) => ({ status, body });
  const firstWeek = YMD.test(String(event.weekStart || "")) ? event.weekStart : null;
  const results = [];
  const priorUses = [];
  let weekStart = firstWeek;
  for (let i = 0; i < weeks; i++) {
    const r = await runPlanWeek({ ...event, weekStart, priorUses: event.mode === "apply" ? undefined : priorUses }, connectDatabase, raw, options);
    if (r.status !== 200) return json(r.status, { ...r.body, failedWeek: i + 1, completedWeeks: results.map((w) => w.weekStart) });
    results.push(r.body);
    for (const s of r.body.slots.filter((x) => x.status === "planned")) {
      priorUses.push({ socialAccountId: s.socialAccountId, placement: s.placement, assetId: s.assetId, at: s.scheduledFor, songKey: s.songKey,
        contentGroup: s.contentGroup || null, shopifyProductId: null, filename: s.filename });
    }
    weekStart = addDaysToYmd(r.body.weekStart, 7);
  }
  return json(200, {
    ok: true, mode: results[0].mode, brand: results[0].brand, weeks, weekStart: results[0].weekStart, weekEnd: results.at(-1).weekEnd,
    planned: results.reduce((n, w) => n + w.slots.filter((s) => s.status === "planned").length, 0),
    gaps: results.reduce((n, w) => n + w.gaps.length, 0),
    inserted: results.reduce((n, w) => n + (w.inserted || 0), 0),
    perWeek: results
  });
}

export async function approvePlannerWeek(event, connectDatabase, json) {
  const brandSlug = String(event.brandSlug || "").trim();
  if (!brandSlug || !YMD.test(String(event.weekStart || ""))) {
    return json(400, { ok: false, error: "brandSlug and weekStart (YYYY-MM-DD) are required" });
  }
  return withClient(connectDatabase, json, "approve-week", async (client) => {
    const brand = await loadBrand(client, brandSlug);
    if (!brand) return json(404, { ok: false, error: "Active brand not found" });
    const weeks = weeksOf(event);
    const { weekStart, from, to } = weekWindow(brand, event.weekStart, weeks);
    const result = await client.query(
      `UPDATE "ScheduledPost" SET "status" = 'approved', "updatedAt" = CURRENT_TIMESTAMP
       WHERE "brandId" = $1 AND "status" = 'planned' AND "scheduledFor" >= $2 AND "scheduledFor" < $3
       RETURNING "id"`, [brand.id, from, to]);
    return json(200, { ok: true, brand: brand.slug, weekStart, weeks, approved: result.rowCount });
  });
}
