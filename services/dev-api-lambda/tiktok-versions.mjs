// TikTok refuses videos under 23 or over 60 frames per second (frame_rate_check_failed). A library video under 23 fps
// (Dean, 2026-12-30) gets a second file rendered at 30 fps, linked by tags, because the Dropbox sync rewrites sourceMetadata:
//   original:  "under-23fps", "fps:15", "tiktok-version:<asset id of the 30 fps file>"   (never planned for TikTok)
//   30 fps:    "tiktok-30fps", "tiktok-version-of:<asset id of the original>"            (planned for TikTok only)
// The planner picks the 30 fps file by itself; a post already scheduled with the original, or one sent by hand, is
// switched to the linked file here.
export const LOW_FPS_TAG = "under-23fps";
export const TIKTOK_VERSION_TAG = "tiktok-30fps";
const VERSION = "tiktok-version:";
const VERSION_OF = "tiktok-version-of:";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const own = (tag) => {
  const t = String(tag).toLowerCase();
  return t === LOW_FPS_TAG || t === TIKTOK_VERSION_TAG || t.startsWith("fps:") || t.startsWith(VERSION) || t.startsWith(VERSION_OF);
};
const plain = (tags) => (Array.isArray(tags) ? tags : []).filter((t) => !own(t));

export function tiktokVersionId(tags) {
  const tag = (Array.isArray(tags) ? tags : []).map(String).find((t) => t.toLowerCase().startsWith(VERSION));
  const id = tag ? tag.slice(VERSION.length) : "";
  return UUID.test(id) ? id : null;
}

/** The linked 30 fps files by id; retired or unready ones are left out, so the original is used and the worker explains. */
export async function tiktokVersions(client, brandId, ids) {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return new Map();
  const rows = (await client.query(
    `SELECT "id","filename",COALESCE("sourcePath","sourceUrl") AS "sourcePath","fileSizeBytes" FROM "Asset"
     WHERE "id" = ANY($1::uuid[]) AND "brandId"=$2 AND "kind"='video' AND "approvalStatus"='approved' AND "ingestStatus"='ready' AND "retiredAt" IS NULL`,
    [wanted, brandId])).rows;
  return new Map(rows.map((r) => [r.id, r]));
}

/** Claimed TikTok posts: hand the worker the 30 fps file when the post's clip has one. */
export async function useTiktokVersions(client, posts) {
  for (const post of posts) {
    const id = post.placement === "carousel" ? null : tiktokVersionId(post.assetTags);
    if (!id) continue;
    const version = (await tiktokVersions(client, post.brandId, [id])).get(id);
    if (version) Object.assign(post, { dropboxPath: version.sourcePath, filename: version.filename, assetBytes: version.fileSizeBytes });
  }
}

const SELECT = `SELECT a."id",a."brandId",a."kind",a."tags",a."retiredAt",a."allowedDestinations",a."excludedDestinations" FROM "Asset" a JOIN "Brand" b ON b."id"=a."brandId"
  WHERE b."slug"=$1 AND a."sourcePathLower"=$2 LIMIT 2`;
// Everything the planner, the copywriter and Review read from a clip, so the 30 fps file behaves like its original.
const COPIED = ["title", "aiDescription", "topic", "contentGroup", "creativeFamily", "creatorNote", "creativeNotes", "collectionId", "campaignId",
  "shopifyProductId", "aspectRatioLabel", "width", "height", "durationMs",
  "eligibilityType", "eligibleFrom", "eligibleUntil", "annualFromMmdd", "annualUntilMmdd", "containsSpecificPricing", "priority",
  "allowedBrandSlugs", "approvalStatus", "ingestStatus", "enrichmentStatus", "producedAt", "firstApprovedAt"];

/**
 * IAM-only "link-tiktok-versions-20261230"; dry run unless mode:"apply"; 1-200 items per call.
 * {brandSlug, sourcePath, fps, tiktokPath}: links the two files and copies the original's metadata and approval.
 * {brandSlug, sourcePath, fps}: only marks the original as too slow for TikTok.
 * Safe to repeat: re-running refreshes the copy. Both files must already be in the library (Dropbox sync).
 */
export async function runLinkTiktokVersions(event, connectDatabase, json) {
  if (event.requestContext || event.rawPath || event.path) return json(403, { ok: false, error: "Direct IAM invocation required" });
  const mode = event.mode === "apply" ? "apply" : "dry-run";
  const items = Array.isArray(event.items) ? event.items : [];
  if (!items.length || items.length > 200) return json(400, { ok: false, error: "items must hold 1-200 entries" });
  let client;
  try {
    client = await connectDatabase();
    const results = [];
    const find = async (slug, path) => (await client.query(SELECT, [String(slug), String(path).toLowerCase()])).rows;
    for (const item of items) {
      const done = (status, more = {}) => results.push({ sourcePath: item?.sourcePath, status, ...more });
      const fps = Number(item?.fps);
      if (!item?.brandSlug || !item?.sourcePath || !(fps > 0 && fps < 23)) { done("rejected", { error: "brandSlug, sourcePath and an fps below 23 are required" }); continue; }
      const originals = await find(item.brandSlug, item.sourcePath);
      if (originals.length !== 1) { done(originals.length ? "ambiguous" : "not-found"); continue; }
      const original = originals[0];
      if (original.kind !== "video" || original.retiredAt) { done(original.retiredAt ? "retired" : "not-a-video"); continue; }
      let version = null;
      if (item.tiktokPath) {
        const found = await find(item.brandSlug, item.tiktokPath);
        if (found.length !== 1) { done("version-not-found", { tiktokPath: item.tiktokPath }); continue; }
        version = found[0];
        if (version.id === original.id || version.kind !== "video" || version.retiredAt) { done("version-unusable", { tiktokPath: item.tiktokPath }); continue; }
      }
      const fpsTag = `fps:${Math.round(fps * 100) / 100}`;
      const base = plain(original.tags);
      const originalTags = [...base, LOW_FPS_TAG, fpsTag, ...(version ? [VERSION + version.id] : [])];
      // An original kept off TikTok on purpose keeps its 30 fps file off TikTok too.
      const allowed = original.allowedDestinations || [], excluded = original.excludedDestinations || [];
      const offTiktok = excluded.includes("tiktok") || (allowed.length > 0 && !allowed.includes("tiktok"));
      if (mode === "apply") {
        await client.query("BEGIN");
        try {
          await client.query('UPDATE "Asset" SET "tags"=$2,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1', [original.id, originalTags]);
          if (version) await client.query(
            `UPDATE "Asset" v SET ${COPIED.map((c) => `"${c}"=o."${c}"`).join(",")},
               "tags"=$3,"allowedDestinations"=ARRAY['tiktok']::text[],"excludedDestinations"=$4,"updatedAt"=CURRENT_TIMESTAMP
             FROM "Asset" o WHERE v."id"=$1 AND o."id"=$2`,
            [version.id, original.id, [...base, TIKTOK_VERSION_TAG, "fps:30", VERSION_OF + original.id], offTiktok ? ["tiktok"] : []]);
          await client.query("COMMIT");
        } catch (error) { await client.query("ROLLBACK"); throw error; }
      }
      done(mode === "apply" ? (version ? "linked" : "marked") : (version ? "would-link" : "would-mark"),
        { assetId: original.id, ...(version ? { tiktokAssetId: version.id, offTiktok } : {}) });
    }
    return json(200, { ok: true, mode, summary: results.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {}), results });
  } catch (error) {
    console.error("[tiktok-versions] link failed", error);
    return json(500, { ok: false, error: error instanceof Error ? error.message : "link failed" });
  } finally {
    if (client) { try { await client.end(); } catch {} }
  }
}
