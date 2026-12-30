import {moveBrandFolder,repairClaudeTestStatus} from "./claude-folder-ops.mjs";
import {relinkMovedDropboxFile} from "./dropbox-file-relink.mjs";
import {runBrandMediaReset} from "./brand-media-reset.mjs";
import {runBrandRootMigration} from "./brand-root-migration.mjs";
import { configurePlannerBrand, runPlanWeek, runPlanWeeks, approvePlannerWeek } from "./planner-v2-db.mjs";
import {runSharedAudioLibrarySetup,LIBRARY_SLUG,LIBRARY_AUDIO_ROOT} from "./shared-audio-library.mjs";
import {runLinkTiktokVersions} from "./tiktok-versions.mjs";
import {runListUntaggedAssets,runTagAssets,runRetireAssets} from "./asset-tagging.mjs";
import {runAddSectorMatchTag} from "./planner-sector-tags.mjs";
import {runBackfillProductLinks} from "./product-links-backfill.mjs";
import {runSharedStockGraphicsSetup,runSharedStockGraphicsTagging,LIBRARY_GRAPHICS_ROOT,LIBRARY_VIDEO_ROOTS} from "./shared-stock-graphics.mjs";
import {runDocumentAssetKindSetup} from "./document-asset-kind.mjs";
import {createBrand, retireBrand} from "./brand-create.mjs";
import {runMultiCamSetup, runMultiCamRecode, handleMultiCam} from "./multicam.mjs";
import {runLinkTrackingSetup, handleLinks} from "./link-tracking.mjs";
import { runPerformance } from "./performance.mjs";
import { runSetTimeTests } from "./time-tests.mjs";
import { runPlannerChangesSetup, runRefreshChanges } from "./planner-changes.mjs";
import {runPostMetricsSetup, runListPostMetricsDue, runRecordPostMetrics, runListPostMetrics, runRecomputeYoutubeMetrics} from "./post-metrics.mjs";
import {runResetAssetCooldown} from "./reset-asset-cooldown.mjs";
import {runCarouselRefill} from "./carousel-refill.mjs";
import {handleOpsTick} from "./ops-tick.mjs";
import { handleConnectionStatus, setPlatformMilestone, setTokenExpiry, renameSocialAccount, listSocialAccounts, feedResponse } from "./connection-status.mjs";
import { handlePostRace } from "./post-race.mjs";
import { handleAssetFeed } from "./asset-feed.mjs";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { S3Client, PutObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { withDropboxIdentityTransaction, findDropboxAsset, getDropboxIdentityGuard, DropboxIdentityConflict } from "./dropbox-identity.mjs";
import { handler as existingHandler } from "./db-main.mjs";
import { gateHttp } from "./api-gate.mjs";
import { handleDropboxUploadSession } from "./dropbox-upload-session.mjs";
import { completeYoutubeConnect } from "./youtube-connect.mjs";
import { completeGmbConnect } from "./gmb-connect.mjs";
import { completeLinkedinConnect } from "./linkedin-connect.mjs";
import { completeMetaConnect } from "./meta-connect.mjs";
import { completeMastodonConnect } from "./mastodon-connect.mjs";
import { completeSubstackConnect } from "./substack-connect.mjs";
import { completeXConnect } from "./x-connect.mjs";
import { completeRedditConnect } from "./reddit-connect.mjs";
import { handlePlannerWeb, handlePlannerOps } from "./planner-ops.mjs";
import { setPostingWindow } from "./posting-window.mjs";
import { completeThreadsConnect } from "./threads-connect.mjs";
import { completeBlueskyConnect } from "./bluesky-connect.mjs";
import { completeSnapchatConnect } from "./snapchat-connect.mjs";
import { completeTiktokConnect } from "./tiktok-connect.mjs";
import { disconnectNetwork, mergeDuplicateAccounts } from "./connection-disconnect.mjs";
import { completePinterestConnect } from "./pinterest-connect.mjs";
import { handlePlannerReview } from "./planner-review.mjs";

const { Client } = pg;
const secrets = new SecretsManagerClient({});
const s3 = new S3Client({});
const lambdaInvoker = new LambdaClient({});

const DROPBOX_BRAND_ROOTS = [
  ["solarmeister", "/1---elettro-brand-os/brands/solarmeister"],
  ["stashbox", "/1---elettro-brand-os/brands/stashbox"],
  ["weightlossdavie", "/1---elettro-brand-os/brands/weightlossdavie"],
  ["neckermann-strom", "/1---elettro-brand-os/brands/neckermann-strom"],
  ["therasbox", "/1---elettro-brand-os/brands/therasbox"],
  ["pianomusicsoothing", "/1---elettro-brand-os/brands/pianomusicsoothing"],
  ["deanpalermo", "/1---elettro-brand-os/brands/deanpalermo"],
  ["rompe", "/1---elettro-brand-os/brands/rompe"],
  ["silverback-music", "/1---elettro-brand-os/brands/silverback-music"],
  ["reggaeland", "/1---elettro-brand-os/brands/reggaeland"],
  ["google-review", "/1---elettro-brand-os/brands/google-review"],
  ["elettro", "/1---elettro-brand-os/brands/elettro"],
  // Shared library: only the audio subtree is indexed (see shared-audio-library.mjs).
  [LIBRARY_SLUG, LIBRARY_AUDIO_ROOT],
  // ...and the stock-graphics subtree (see shared-stock-graphics.mjs),
  [LIBRARY_SLUG, LIBRARY_GRAPHICS_ROOT],
  // ...and the seasonal stock-video subtrees (Christmas, New Year 2027; the rest of stock-videos stays unindexed).
  ...LIBRARY_VIDEO_ROOTS.map((root) => [LIBRARY_SLUG, root])
];

function json(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  };
}

function assetKindFromName(name = "") {
  const lower = name.toLowerCase();
  if (/\.(mp4|mov|m4v|avi|webm|mkv)$/i.test(lower)) return "video";
  if (/\.(jpg|jpeg|png|webp|gif|tif|tiff|heic|avif)$/i.test(lower)) return "image";
  if (/\.(wav|mp3|m4a|aac|flac|aif|aiff|ogg)$/i.test(lower)) return "audio";
  if (/\.pdf$/i.test(lower)) return "document";
  return null;
}

function brandSlugForDropboxPath(pathLower = "") {
  const normalized = pathLower.toLowerCase();
  const match = [...DROPBOX_BRAND_ROOTS]
    .sort((a, b) => b[1].length - a[1].length)
    .find(([, root]) => normalized === root || normalized.startsWith(`${root}/`));
  return match?.[0] ?? null;
}

async function connectDatabase() {
  const secretId = process.env.DB_SECRET_NAME;
  const hostOverride = process.env.DB_HOST;

  if (!secretId) {
    throw new Error("DB_SECRET_NAME is not configured");
  }

  const response = await secrets.send(
    new GetSecretValueCommand({ SecretId: secretId })
  );

  if (!response.SecretString) {
    throw new Error("Database secret has no SecretString value");
  }

  const secret = JSON.parse(response.SecretString);
  const host = hostOverride || secret.host;
  const port = Number(secret.port || 5432);
  const database = secret.dbname || secret.database || "postgres";
  const user = secret.username;
  const password = secret.password;

  if (!host || !user || !password) {
    throw new Error("Database secret is missing host/username/password");
  }

  const client = new Client({
    host,
    port,
    database,
    user,
    password,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 5000,
    query_timeout: 10000
  });

  await client.connect();
  return client;
}


function folderHintsFromPath(sourcePath = "", brandSlug = "") {
  const normalized = String(sourcePath || "").replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  const root = brandSlug.toLowerCase() === LIBRARY_SLUG
    ? ([LIBRARY_GRAPHICS_ROOT, ...LIBRARY_VIDEO_ROOTS].map((r) => `${r.toLowerCase()}/`).find((r) => lower.includes(r)) || `${LIBRARY_AUDIO_ROOT.toLowerCase()}/`)
    : `/1---elettro-brand-os/brands/${brandSlug.toLowerCase()}/`;
  const start = lower.indexOf(root);
  const relative = start >= 0 ? normalized.slice(start + root.length) : normalized.replace(/^\/+/, "");
  const parts = relative.split("/").filter(Boolean);
  const filename = parts.pop() || "";
  const typeHint = parts[0] || null;
  const topicHint = parts[1] || null;
  const ratioHint = parts.find((part) => /^\d{1,2}x\d{1,2}$/i.test(part)) || null;

  return {
    folderPath: parts.join("/"),
    typeHint,
    topicHint,
    aspectRatioLabel: ratioHint,
    filename
  };
}

async function backfillFolderHints(event) {
  let client;
  try {
    client = await connectDatabase();

    const limit = Math.min(Math.max(Number(event?.limit || 500), 1), 1000);
    const rows = await client.query(
      `SELECT
         a."id",
         a."sourcePath",
         a."aspectRatioLabel",
         b."slug" AS "brandSlug"
       FROM "Asset" a
       JOIN "Brand" b ON b."id" = a."brandId"
       WHERE a."sourceType" = 'dropbox'
         AND a."retiredAt" IS NULL
         AND a."ingestStatus" IN ('raw','needs_metadata')
       ORDER BY a."createdAt" ASC
       LIMIT $1`,
      [limit]
    );

    let updated = 0;
    for (const row of rows.rows) {
      const hints = folderHintsFromPath(row.sourcePath || "", row.brandSlug || "");
      await client.query(
        `UPDATE "Asset"
         SET "folderSuggestions" = $2::jsonb,
             "aspectRatioLabel" = COALESCE("aspectRatioLabel", $3),

             "enrichmentStatus" = CASE WHEN "enrichmentStatus" = 'pending' THEN 'suggested'::"EnrichmentStatus" ELSE "enrichmentStatus" END,
             "updatedAt" = CURRENT_TIMESTAMP
         WHERE "id" = $1`,
        [row.id, JSON.stringify(hints), hints.aspectRatioLabel]
      );
      updated += 1;
    }

    return json(200, {
      ok: true,
      message: "Folder hints backfilled",
      scanned: rows.rowCount,
      updated
    });
  } catch (error) {
    console.error("[metadata-backfill] failed", error);
    return json(500, {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown metadata backfill error"
    });
  } finally {
    if (client) {
      try { await client.end(); } catch {}
    }
  }
}


function normalizeBulkMetadata(input = {}) {
  const clean = {};
  const copy = (key) => {
    if (Object.prototype.hasOwnProperty.call(input, key)) {
      const value = input[key];
      clean[key] = typeof value === "string" ? value.trim() || null : value;
    }
  };

  ["title", "topic", "contentGroup", "creativeFamily", "priority", "eligibilityType", "creativeNotes"].forEach(copy);

  if (Object.prototype.hasOwnProperty.call(input, "allowedBrandSlugs")) {
    clean.allowedBrandSlugs = Array.isArray(input.allowedBrandSlugs)
      ? [...new Set(input.allowedBrandSlugs.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim().toLowerCase()))]
      : [];
  }
  if (Object.prototype.hasOwnProperty.call(input, "durationMs")) {
    const ms = Number(input.durationMs);
    clean.durationMs = Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : null;
  }

  if (Object.prototype.hasOwnProperty.call(input, "tags")) {
    const seen = new Set();
    clean.tags = Array.isArray(input.tags)
      ? input.tags
          .filter((value) => typeof value === "string")
          .map((value) => value.trim())
          .filter(Boolean)
          .filter((value) => {
            const key = value.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          })
      : [];
  }

  if (Object.prototype.hasOwnProperty.call(input, "commerceLinks")) {
    const seenLinks = new Set();
    clean.commerceLinks = Array.isArray(input.commerceLinks)
      ? input.commerceLinks
          .filter((value) => typeof value === "string")
          .map((value) => value.trim())
          .filter(Boolean)
          .filter((value) => {
            const key = value.toLowerCase();
            if (seenLinks.has(key)) return false;
            seenLinks.add(key);
            return true;
          })
      : [];
  }

  if (Object.prototype.hasOwnProperty.call(input, "containsSpecificPricing")) {
    clean.containsSpecificPricing = Boolean(input.containsSpecificPricing);
    if (clean.containsSpecificPricing) clean.eligibilityType = "one_time";
  }

  if (Object.prototype.hasOwnProperty.call(input, "allowedDestinations")) {
    clean.allowedDestinations = Array.isArray(input.allowedDestinations)
      ? input.allowedDestinations.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim())
      : [];
  }

  if (Object.prototype.hasOwnProperty.call(input, "excludedDestinations")) {
    clean.excludedDestinations = Array.isArray(input.excludedDestinations)
      ? input.excludedDestinations.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim())
      : [];
  }

  if (Object.prototype.hasOwnProperty.call(input, "eligibleFrom")) {
    clean.eligibleFrom = input.eligibleFrom || null;
  }
  if (Object.prototype.hasOwnProperty.call(input, "eligibleUntil")) {
    clean.eligibleUntil = input.eligibleUntil || null;
  }
  if (Object.prototype.hasOwnProperty.call(input, "annualFromMmdd")) {
    clean.annualFromMmdd = input.annualFromMmdd || null;
  }
  if (Object.prototype.hasOwnProperty.call(input, "annualUntilMmdd")) {
    clean.annualUntilMmdd = input.annualUntilMmdd || null;
  }

  return clean;
}

async function bulkUpdateAssets(event) {
  let client;
  try {
    client = await connectDatabase();

    let body = event?.body;
    if (typeof body === "string") {
      body = body ? JSON.parse(body) : {};
    }
    body = body || {};

    const assetIds = Array.isArray(body.assetIds)
      ? body.assetIds.filter((id) => typeof id === "string" && id.trim())
      : [];

    if (!assetIds.length) {
      return json(400, { ok: false, error: "assetIds is required" });
    }

    const metadata = normalizeBulkMetadata(body.metadata || {});
    const values = [assetIds];
    const sets = [];
    let param = 2;

    const addSet = (column, value, cast = "") => {
      sets.push('"' + column + '" = ' + String.fromCharCode(36) + param + cast);
      values.push(value);
      param += 1;
    };

    if (Object.prototype.hasOwnProperty.call(metadata, "title")) addSet("title", metadata.title);
    if (Object.prototype.hasOwnProperty.call(metadata, "topic")) addSet("topic", metadata.topic);
    if (Object.prototype.hasOwnProperty.call(metadata, "contentGroup")) addSet("contentGroup", metadata.contentGroup);
    if (Object.prototype.hasOwnProperty.call(metadata, "creativeFamily")) addSet("creativeFamily", metadata.creativeFamily);
    if (Object.prototype.hasOwnProperty.call(metadata, "priority")) addSet("priority", metadata.priority);
    if (Object.prototype.hasOwnProperty.call(metadata, "eligibilityType")) addSet("eligibilityType", metadata.eligibilityType, '::"EligibilityType"');
    if (Object.prototype.hasOwnProperty.call(metadata, "eligibleFrom")) addSet("eligibleFrom", metadata.eligibleFrom, "::date");
    if (Object.prototype.hasOwnProperty.call(metadata, "eligibleUntil")) addSet("eligibleUntil", metadata.eligibleUntil, "::date");
    if (Object.prototype.hasOwnProperty.call(metadata, "annualFromMmdd")) addSet("annualFromMmdd", metadata.annualFromMmdd);
    if (Object.prototype.hasOwnProperty.call(metadata, "annualUntilMmdd")) addSet("annualUntilMmdd", metadata.annualUntilMmdd);
    if (Object.prototype.hasOwnProperty.call(metadata, "creativeNotes")) addSet("creativeNotes", metadata.creativeNotes);
    if (Object.prototype.hasOwnProperty.call(metadata, "tags")) addSet("tags", metadata.tags);
    if (Object.prototype.hasOwnProperty.call(metadata, "commerceLinks")) addSet("commerceLinks", metadata.commerceLinks);
    if (Object.prototype.hasOwnProperty.call(metadata, "containsSpecificPricing")) addSet("containsSpecificPricing", metadata.containsSpecificPricing);
    if (Object.prototype.hasOwnProperty.call(metadata, "allowedDestinations")) addSet("allowedDestinations", metadata.allowedDestinations);
    if (Object.prototype.hasOwnProperty.call(metadata, "excludedDestinations")) addSet("excludedDestinations", metadata.excludedDestinations);
    if (Object.prototype.hasOwnProperty.call(metadata, "allowedBrandSlugs")) addSet("allowedBrandSlugs", metadata.allowedBrandSlugs);
    if (Object.prototype.hasOwnProperty.call(metadata, "durationMs")) addSet("durationMs", metadata.durationMs);

    // Metadata-only AI edits must not advance ingest/enrichment workflow.
    // Existing dashboard review and mark-ready behavior remains the default.
    if (body.preserveWorkflowState === true && body.markReady) {
      return json(400, { ok: false, error: "Cannot preserve workflow state and mark ready" });
    }
    if (body.preserveWorkflowState !== true) {
      sets.push('"enrichmentStatus" = \'reviewed\'::"EnrichmentStatus"');
      if (body.markReady) {
        sets.push('"ingestStatus" = \'ready\'::"IngestStatus"');
        sets.push('"firstApprovedAt" = COALESCE("firstApprovedAt", CURRENT_TIMESTAMP)');
      } else {
        sets.push('"ingestStatus" = CASE WHEN "ingestStatus" = \'raw\' THEN \'needs_metadata\'::"IngestStatus" ELSE "ingestStatus" END');
      }
    }

    sets.push('"updatedAt" = CURRENT_TIMESTAMP');

    const result = await client.query(
      `UPDATE "Asset"
       SET ${sets.join(", ")}
       WHERE "id" = ANY($1::uuid[])
         AND "retiredAt" IS NULL
       RETURNING "id","ingestStatus","enrichmentStatus"`,
      values
    );

    return json(200, {
      ok: true,
      updated: result.rowCount,
      assets: result.rows
    });
  } catch (error) {
    console.error("[bulk-metadata] failed", error);
    return json(500, {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown bulk metadata error"
    });
  } finally {
    if (client) {
      try { await client.end(); } catch {}
    }
  }
}

async function ingestDropboxPage(event) {
  let client;

  try {
    client = await connectDatabase();

    const organization = await client.query(
      'SELECT "id" FROM "Organization" WHERE "slug" = $1 LIMIT 1',
      ["elettro"]
    );

    if (!organization.rows[0]) {
      throw new Error("Elettro organization not found");
    }

    const organizationId = organization.rows[0].id;

    const connection = await client.query(
      'SELECT "id" FROM "StorageConnection" WHERE "organizationId" = $1 AND "provider" = $2 LIMIT 1',
      [organizationId, "dropbox"]
    );

    if (!connection.rows[0]) {
      throw new Error("Dropbox connection is not registered. Run register-dropbox first.");
    }

    const storageConnectionId = connection.rows[0].id;
    const entries = Array.isArray(event.entries) ? event.entries : [];

    const brandRows = await client.query(
      'SELECT "id","slug" FROM "Brand" WHERE "organizationId" = $1',
      [organizationId]
    );

    const brandIdBySlug = new Map(
      brandRows.rows.map((row) => [row.slug, row.id])
    );

    const rootRows = await client.query(
      'SELECT "id","brandId","rootPathLower" FROM "BrandStorageRoot" WHERE "storageConnectionId" = $1',
      [storageConnectionId]
    );

    const rootByBrandId = new Map(
      rootRows.rows.map((row) => [row.brandId, row.id])
    );
    // A brand may hold several roots (the shared library has audio + stock-graphics).
    const rootsByBrandId = new Map();
    for (const row of rootRows.rows) {
      const list = rootsByBrandId.get(row.brandId) || [];
      list.push({id: row.id, path: String(row.rootPathLower || "").toLowerCase()});
      rootsByBrandId.set(row.brandId, list);
    }
    // Only index files under the root the database has registered for the brand, so
    // code and database cut over together (see brand-root-migration.mjs).
    const rootPathByBrandId = new Map(
      rootRows.rows.map((row) => [row.brandId, String(row.rootPathLower || "").toLowerCase()])
    );

    let indexed = 0;
    let skipped = 0;

    for (const entry of entries) {
      if (entry?.[".tag"] !== "file") continue;

      const kind = assetKindFromName(entry.name);
      if (!kind) {
        skipped += 1;
        continue;
      }

      const pathLower = (entry.path_lower || "").toLowerCase();
      const brandSlug = brandSlugForDropboxPath(pathLower);
      const brandId = brandIdBySlug.get(brandSlug);

      const matchedRoot = (rootsByBrandId.get(brandId) || []).find((r) => r.path && pathLower.startsWith(`${r.path}/`));
      if (!brandId || !matchedRoot) {
        skipped += 1;
        continue;
      }

      const sourceMetadata = JSON.stringify({
        rev: entry.rev || null,
        serverModified: entry.server_modified || null,
        clientModified: entry.client_modified || null
      });
      const folderHints = folderHintsFromPath(
        entry.path_display || entry.path_lower || "",
        brandSlug || ""
      );

      const existing = await client.query(
        `SELECT "id" FROM "Asset"
         WHERE "brandId" = $1
           AND "sourceType" = 'dropbox'
           AND ("sourceFileId" = $2 OR "sourceExternalId" = $2)
         LIMIT 1`,
        [brandId, entry.id]
      );

      if (existing.rows[0]) {
        await client.query(
          `UPDATE "Asset"
           SET "storageRootId" = $2,
               "sourcePath" = $3,
               "sourcePathLower" = $4,
               "contentHash" = $5,
               "filename" = $6,
               "fileSizeBytes" = $7,
               "kind" = $8::"AssetKind",
               "sourceMetadata" = $9::jsonb,
               "folderSuggestions" = $10::jsonb,
               "aspectRatioLabel" = COALESCE("aspectRatioLabel", $11),

                -- Rediscovery refreshes facts but never changes ingestion status.
               "enrichmentStatus" = CASE WHEN "enrichmentStatus" = 'pending' THEN 'suggested'::"EnrichmentStatus" ELSE "enrichmentStatus" END,
               "updatedAt" = CURRENT_TIMESTAMP
           WHERE "id" = $1`,
          [
            existing.rows[0].id,
            matchedRoot.id,
            entry.path_display || entry.path_lower,
            pathLower,
            entry.content_hash || null,
            entry.name,
            String(entry.size || 0),
            kind,
            sourceMetadata,
            JSON.stringify(folderHints),
            folderHints.aspectRatioLabel
          ]
        );
      } else {
        await client.query(
          `INSERT INTO "Asset"
            ("brandId","storageRootId","sourceType","sourceFileId","sourceMetadata",
             "sourcePath","sourcePathLower","contentHash","filename","fileSizeBytes",
             "kind","folderSuggestions","aspectRatioLabel","ingestStatus","enrichmentStatus","approvalStatus","updatedAt")
           VALUES
            ($1,$2,'dropbox',$3,$4::jsonb,$5,$6,$7,$8,$9,$10::"AssetKind",$11::jsonb,$12,
             'needs_metadata','suggested','approved',CURRENT_TIMESTAMP)`,
          [
            brandId,
            matchedRoot.id,
            entry.id,
            sourceMetadata,
            entry.path_display || entry.path_lower,
            pathLower,
            entry.content_hash || null,
            entry.name,
            String(entry.size || 0),
            kind,
            JSON.stringify(folderHints),
            folderHints.aspectRatioLabel
          ]
        );
      }

      indexed += 1;
    }

    await client.query(
      `UPDATE "StorageConnection"
       SET "accountRef" = $2,
           "syncCursor" = $3,
           "lastSyncedAt" = CURRENT_TIMESTAMP,
           "status" = 'active',
           "updatedAt" = CURRENT_TIMESTAMP
       WHERE "id" = $1`,
      [
        storageConnectionId,
        event.accountRef || "dropbox",
        event.cursor || null
      ]
    );

    return json(200, {
      ok: true,
      message: "Dropbox metadata page ingested",
      indexed,
      skipped,
      hasMore: Boolean(event.hasMore),
      cursor: event.cursor || null
    });
  } catch (error) {
    console.error("[dropbox-ingest] failed", error);
    return json(500, {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown Dropbox ingest error"
    });
  } finally {
    if (client) {
      try {
        await client.end();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}


function parseJsonBody(event) {
  let body = event?.body;
  if (typeof body === "string") {
    try { return body ? JSON.parse(body) : {}; } catch { return {}; }
  }
  return body && typeof body === "object" ? body : {};
}

function weekdayNameForYmd(ymd) {
  const [year, month, day] = ymd.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    timeZone: "UTC"
  }).format(new Date(Date.UTC(year, month - 1, day, 12, 0, 0)));
}

function addDaysToYmd(ymd, days) {
  const [year, month, day] = ymd.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days, 12, 0, 0));
  return [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0")
  ].join("-");
}

function ymdInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}

function localDateTimeToUtc(ymd, hhmm, timeZone) {
  const [year, month, day] = ymd.split("-").map(Number);
  const [hour, minute] = String(hhmm || "12:00").split(":").map(Number);
  let utcMillis = Date.UTC(year, month - 1, day, hour || 0, minute || 0, 0);

  for (let i = 0; i < 2; i += 1) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    }).formatToParts(new Date(utcMillis));
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const rendered = Date.UTC(
      Number(values.year),
      Number(values.month) - 1,
      Number(values.day),
      Number(values.hour === "24" ? "0" : values.hour),
      Number(values.minute),
      0
    );
    const desired = Date.UTC(year, month - 1, day, hour || 0, minute || 0, 0);
    utcMillis += desired - rendered;
  }

  return new Date(utcMillis);
}

function normalizePreferredDays(days) {
  const aliases = {
    sun: "Sun", sunday: "Sun",
    mon: "Mon", monday: "Mon",
    tue: "Tue", tues: "Tue", tuesday: "Tue",
    wed: "Wed", wednesday: "Wed",
    thu: "Thu", thur: "Thu", thurs: "Thu", thursday: "Thu",
    fri: "Fri", friday: "Fri",
    sat: "Sat", saturday: "Sat"
  };
  return (Array.isArray(days) ? days : [])
    .map((value) => aliases[String(value).trim().toLowerCase()])
    .filter(Boolean);
}

function dateInsideAssetEligibility(asset, slotDate) {
  const ymd = slotDate.toISOString().slice(0, 10);

  if (asset.eligibilityType === "one_time") {
    const from = asset.eligibleFrom ? String(asset.eligibleFrom).slice(0, 10) : null;
    const until = asset.eligibleUntil ? String(asset.eligibleUntil).slice(0, 10) : null;
    if (from && ymd < from) return false;
    if (until && ymd > until) return false;
  }

  if (asset.eligibilityType === "annual") {
    const mmdd = Number(ymd.slice(5, 7) + ymd.slice(8, 10));
    const from = Number(asset.annualFromMmdd || 0);
    const until = Number(asset.annualUntilMmdd || 0);
    if (from && until) {
      if (from <= until) {
        if (mmdd < from || mmdd > until) return false;
      } else if (!(mmdd >= from || mmdd <= until)) {
        return false;
      }
    }
  }

  return true;
}

function destinationAllowed(asset, destination) {
  const allowed = Array.isArray(asset.allowedDestinations) ? asset.allowedDestinations : [];
  const excluded = Array.isArray(asset.excludedDestinations) ? asset.excludedDestinations : [];
  if (excluded.includes(destination)) return false;
  if (allowed.length > 0 && !allowed.includes(destination)) return false;
  return true;
}

function placementCompatible(asset, destination, placement) {
  const p = String(placement || "").toLowerCase();
  const d = String(destination || "").toLowerCase();

  if ((p.includes("short") || p.includes("reel")) && asset.kind !== "video") return false;
  if (d === "youtube" && p.includes("short") && asset.kind !== "video") return false;

  return true;
}

function priorityScore(priority) {
  if (priority === "hero") return 40;
  if (priority === "high") return 25;
  if (priority === "low") return 0;
  return 10;
}

function daysBetween(later, earlier) {
  return Math.max(0, (later.getTime() - earlier.getTime()) / 86400000);
}

async function runPlannerV1(event) {
  let client;
  try {
    client = await connectDatabase();
    const body = parseJsonBody(event);
    const brandSlug = String(body.brandSlug || event?.brandSlug || "").trim();
    const horizonDays = Math.min(Math.max(Number(body.horizonDays || event?.horizonDays || 14), 1), 30);

    if (!brandSlug) {
      return json(400, { ok: false, error: "brandSlug is required" });
    }

    const brandResult = await client.query(
      'SELECT "id","slug","name","timezone" FROM "Brand" WHERE "slug" = $1 AND "status" = $2 LIMIT 1',
      [brandSlug, "active"]
    );
    const brand = brandResult.rows[0];
    if (!brand) return json(404, { ok: false, error: "Active brand not found" });

    const rulesResult = await client.query(
      `SELECT
         cr."id" AS "cadenceRuleId",
         cr."placement",
         cr."postsPerWeek",
         cr."preferredDays",
         cr."preferredStartTime",
         cr."preferredEndTime",
         sa."id" AS "socialAccountId",
         sa."destination",
         sa."accountName",
         sa."publishingMode",
         sa."timezone"
       FROM "CadenceRule" cr
       JOIN "SocialAccount" sa ON sa."id" = cr."socialAccountId"
       WHERE sa."brandId" = $1
         AND sa."status" = 'active'
         AND cr."active" = TRUE
         AND cr."postsPerWeek" > 0
       ORDER BY sa."destination", cr."placement"`,
      [brand.id]
    );

    if (!rulesResult.rowCount) {
      return json(200, {
        ok: true,
        brand: brand.slug,
        horizonDays,
        planned: 0,
        skippedExisting: 0,
        gaps: [],
        message: "No active cadence rules are configured for this brand"
      });
    }

    const assetsResult = await client.query(
      `SELECT
         a."id",
         a."filename",
         a."kind",
         a."sourcePath",
         a."sourceUrl",
         a."approvalStatus",
         a."ingestStatus",
         a."retiredAt",
         a."eligibilityType",
         a."eligibleFrom",
         a."eligibleUntil",
         a."annualFromMmdd",
         a."annualUntilMmdd",
         a."priority",
         a."allowedDestinations",
         a."excludedDestinations",
         a."creativeFamily",
         a."contentGroup",
         a."topic",
         a."campaignId",
         a."shopifyProductId"
       FROM "Asset" a
       WHERE a."brandId" = $1
         AND a."approvalStatus" = 'approved'
         AND a."ingestStatus" = 'ready'
         AND a."retiredAt" IS NULL
         AND (a."sourcePath" IS NOT NULL OR a."sourceUrl" IS NOT NULL)`,
      [brand.id]
    );

    const startYmd = ymdInTimeZone(new Date(), brand.timezone || "America/New_York");
    const horizonEnd = localDateTimeToUtc(addDaysToYmd(startYmd, horizonDays), "00:00", brand.timezone || "America/New_York");

    const historyResult = await client.query(
      `SELECT
         pl."socialAccountId",
         pl."assetId",
         pl."publishedAt",
         pl."creativeFamilySnapshot",
         pl."campaignSnapshot",
         a."shopifyProductId"
       FROM "PublicationLedger" pl
       LEFT JOIN "Asset" a ON a."id" = pl."assetId"
       WHERE pl."brandId" = $1
         AND pl."publishedAt" >= CURRENT_TIMESTAMP - INTERVAL '90 days'
       ORDER BY pl."publishedAt" DESC`,
      [brand.id]
    );

    const plannedExistingResult = await client.query(
      `SELECT
         sp."id",
         sp."socialAccountId",
         sp."assetId",
         sp."placement",
         sp."scheduledFor",
         a."creativeFamily",
         a."campaignId",
         a."shopifyProductId"
       FROM "ScheduledPost" sp
       JOIN "Asset" a ON a."id" = sp."assetId"
       WHERE sp."brandId" = $1
         AND sp."scheduledFor" >= CURRENT_TIMESTAMP
         AND sp."scheduledFor" < $2
         AND sp."status" IN ('planned','approved','queued')`,
      [brand.id, horizonEnd]
    );

    const plannedInRun = [];
    const gaps = [];
    let planned = 0;
    let skippedExisting = 0;

    for (const rule of rulesResult.rows) {
      const accountTimeZone = rule.timezone || brand.timezone || "America/New_York";
      const preferredDays = normalizePreferredDays(rule.preferredDays);
      const eligibleDays = [];

      for (let offset = 0; offset < horizonDays; offset += 1) {
        const ymd = addDaysToYmd(startYmd, offset);
        const weekday = weekdayNameForYmd(ymd);
        if (preferredDays.length && !preferredDays.includes(weekday)) continue;
        eligibleDays.push(ymd);
      }

      const targetSlots = Math.max(1, Math.round(Number(rule.postsPerWeek) * horizonDays / 7));
      const chosenDays = [];
      if (eligibleDays.length <= targetSlots) {
        chosenDays.push(...eligibleDays);
      } else {
        for (let i = 0; i < targetSlots; i += 1) {
          const index = Math.min(
            eligibleDays.length - 1,
            Math.round(i * (eligibleDays.length - 1) / Math.max(targetSlots - 1, 1))
          );
          if (!chosenDays.includes(eligibleDays[index])) chosenDays.push(eligibleDays[index]);
        }
      }

      for (const ymd of chosenDays) {
        const scheduledFor = localDateTimeToUtc(
          ymd,
          rule.preferredStartTime || "12:00",
          accountTimeZone
        );

        if (scheduledFor.getTime() <= Date.now()) continue;

        const existingSlot = plannedExistingResult.rows.find((post) =>
          post.socialAccountId === rule.socialAccountId &&
          String(post.placement).toLowerCase() === String(rule.placement).toLowerCase() &&
          Math.abs(new Date(post.scheduledFor).getTime() - scheduledFor.getTime()) < 30 * 60000
        );

        if (existingSlot) {
          skippedExisting += 1;
          continue;
        }

        const sameAccountLedger = historyResult.rows.filter(
          (entry) => entry.socialAccountId === rule.socialAccountId
        );
        const sameAccountPlanned = [
          ...plannedExistingResult.rows.filter((entry) => entry.socialAccountId === rule.socialAccountId),
          ...plannedInRun.filter((entry) => entry.socialAccountId === rule.socialAccountId)
        ];

        const candidates = [];

        for (const asset of assetsResult.rows) {
          if (!dateInsideAssetEligibility(asset, scheduledFor)) continue;
          if (!destinationAllowed(asset, rule.destination)) continue;
          if (!placementCompatible(asset, rule.destination, rule.placement)) continue;

          const ledgerUses = sameAccountLedger.filter((entry) => entry.assetId === asset.id);
          const plannedUses = sameAccountPlanned.filter((entry) => entry.assetId === asset.id);

          const recentExactLedger = ledgerUses.some(
            (entry) => daysBetween(scheduledFor, new Date(entry.publishedAt)) < 45
          );
          const recentExactPlanned = plannedUses.some(
            (entry) => Math.abs(daysBetween(scheduledFor, new Date(entry.scheduledFor))) < 45
          );
          if (recentExactLedger || recentExactPlanned) continue;

          if (asset.creativeFamily) {
            const recentFamilyLedger = sameAccountLedger.some((entry) =>
              entry.creativeFamilySnapshot === asset.creativeFamily &&
              daysBetween(scheduledFor, new Date(entry.publishedAt)) < 21
            );
            const recentFamilyPlanned = sameAccountPlanned.some((entry) =>
              entry.creativeFamily === asset.creativeFamily &&
              Math.abs(daysBetween(scheduledFor, new Date(entry.scheduledFor))) < 21
            );
            if (recentFamilyLedger || recentFamilyPlanned) continue;
          }

          if (asset.shopifyProductId) {
            const recentProductLedger = sameAccountLedger.some((entry) =>
              entry.shopifyProductId === asset.shopifyProductId &&
              daysBetween(scheduledFor, new Date(entry.publishedAt)) < 5
            );
            const recentProductPlanned = sameAccountPlanned.some((entry) =>
              entry.shopifyProductId === asset.shopifyProductId &&
              Math.abs(daysBetween(scheduledFor, new Date(entry.scheduledFor))) < 5
            );
            if (recentProductLedger || recentProductPlanned) continue;
          }

          if (asset.campaignId && sameAccountPlanned.length) {
            const prior = [...sameAccountPlanned]
              .filter((entry) => new Date(entry.scheduledFor).getTime() < scheduledFor.getTime())
              .sort((a, b) => new Date(b.scheduledFor) - new Date(a.scheduledFor))[0];
            if (prior?.campaignId === asset.campaignId) continue;
          }

          const lastUse = ledgerUses[0]?.publishedAt ? new Date(ledgerUses[0].publishedAt) : null;
          const lastUseScore = lastUse
            ? Math.min(60, daysBetween(scheduledFor, lastUse))
            : 60;
          const priority = priorityScore(asset.priority);
          const selectedSameGroup = plannedInRun.filter(
            (entry) => entry.socialAccountId === rule.socialAccountId &&
              entry.contentGroup &&
              entry.contentGroup === asset.contentGroup
          ).length;
          const balance = Math.max(0, 15 - selectedSameGroup * 5);
          const seasonal = asset.eligibilityType === "annual" ? 5 : 0;
          const total = lastUseScore + priority + balance + seasonal;

          candidates.push({
            asset,
            score: total,
            breakdown: {
              lastUse: Number(lastUseScore.toFixed(2)),
              priority,
              contentBalance: balance,
              seasonal
            },
            lastUsedAt: lastUse ? lastUse.toISOString() : null
          });
        }

        candidates.sort((a, b) =>
          b.score - a.score ||
          String(a.asset.filename).localeCompare(String(b.asset.filename))
        );

        const winner = candidates[0];

        if (!winner) {
          gaps.push({
            socialAccountId: rule.socialAccountId,
            destination: rule.destination,
            placement: rule.placement,
            scheduledFor: scheduledFor.toISOString(),
            reason: "No asset passed hard filters and cooldowns"
          });
          continue;
        }

        const reason =
          `Selected ${winner.asset.filename} with score ${winner.score.toFixed(2)}. ` +
          `Last use: ${winner.lastUsedAt || "never"}; priority: ${winner.asset.priority || "normal"}.`;

        const inserted = await client.query(
          `INSERT INTO "ScheduledPost"
            ("brandId","socialAccountId","assetId","placement","scheduledFor","status",
             "selectionReason","scoreBreakdown","publishingMode","updatedAt")
           VALUES ($1,$2,$3,$4,$5,'planned',$6,$7::jsonb,$8,CURRENT_TIMESTAMP)
           RETURNING "id","scheduledFor"`,
          [
            brand.id,
            rule.socialAccountId,
            winner.asset.id,
            rule.placement,
            scheduledFor,
            reason,
            JSON.stringify(winner.breakdown),
            rule.publishingMode || "handoff"
          ]
        );

        planned += 1;
        plannedInRun.push({
          id: inserted.rows[0].id,
          socialAccountId: rule.socialAccountId,
          assetId: winner.asset.id,
          placement: rule.placement,
          scheduledFor: inserted.rows[0].scheduledFor,
          creativeFamily: winner.asset.creativeFamily,
          campaignId: winner.asset.campaignId,
          shopifyProductId: winner.asset.shopifyProductId,
          contentGroup: winner.asset.contentGroup
        });
      }
    }

    return json(200, {
      ok: true,
      brand: brand.slug,
      horizonDays,
      rules: rulesResult.rowCount,
      eligibleAssets: assetsResult.rowCount,
      planned,
      skippedExisting,
      gaps,
      message: "Planner V1 run completed"
    });
  } catch (error) {
    console.error("[planner-v1] failed", error);
    return json(500, {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown planner error"
    });
  } finally {
    if (client) {
      try { await client.end(); } catch {}
    }
  }
}


async function configurePlannerAccount(event) {
  let client;
  try {
    client = await connectDatabase();
    const body = parseJsonBody(event);

    const brandSlug = String(body.brandSlug || event?.brandSlug || "").trim();
    const destination = String(body.destination || event?.destination || "").trim().toLowerCase();
    const accountName = String(body.accountName || event?.accountName || "").trim();
    const placement = String(body.placement || event?.placement || "").trim();
    const publishingMode = String(body.publishingMode || event?.publishingMode || "handoff").trim();
    const postsPerWeek = Math.max(0, Number(body.postsPerWeek ?? event?.postsPerWeek ?? 3));
    const preferredDays = Array.isArray(body.preferredDays || event?.preferredDays)
      ? (body.preferredDays || event.preferredDays)
      : [];
    const preferredStartTime = String(body.preferredStartTime || event?.preferredStartTime || "12:00").trim();

    if (!brandSlug || !destination || !accountName || !placement) {
      return json(400, {
        ok: false,
        error: "brandSlug, destination, accountName, and placement are required"
      });
    }

    const brandResult = await client.query(
      'SELECT "id","timezone" FROM "Brand" WHERE "slug" = $1 AND "status" = $2 LIMIT 1',
      [brandSlug, "active"]
    );
    const brand = brandResult.rows[0];
    if (!brand) return json(404, { ok: false, error: "Active brand not found" });

    await client.query("BEGIN");
    try {
      let accountResult = await client.query(
        `SELECT "id" FROM "SocialAccount"
         WHERE "brandId" = $1 AND "destination" = $2 AND "accountName" = $3
         LIMIT 1`,
        [brand.id, destination, accountName]
      );

      let socialAccountId = accountResult.rows[0]?.id;

      if (!socialAccountId) {
        accountResult = await client.query(
          `INSERT INTO "SocialAccount"
            ("brandId","destination","accountName","publishingMode","timezone","status","updatedAt")
           VALUES ($1,$2,$3,$4,$5,'active',CURRENT_TIMESTAMP)
           RETURNING "id"`,
          [brand.id, destination, accountName, publishingMode, brand.timezone || "America/New_York"]
        );
        socialAccountId = accountResult.rows[0].id;
      } else {
        await client.query(
          `UPDATE "SocialAccount"
           SET "publishingMode" = $2,
               "timezone" = $3,
               "status" = 'active',
               "updatedAt" = CURRENT_TIMESTAMP
           WHERE "id" = $1`,
          [socialAccountId, publishingMode, brand.timezone || "America/New_York"]
        );
      }

      let cadenceResult = await client.query(
        `SELECT "id" FROM "CadenceRule"
         WHERE "socialAccountId" = $1 AND "placement" = $2
         LIMIT 1`,
        [socialAccountId, placement]
      );

      let cadenceRuleId = cadenceResult.rows[0]?.id;

      if (!cadenceRuleId) {
        cadenceResult = await client.query(
          `INSERT INTO "CadenceRule"
            ("socialAccountId","placement","postsPerWeek","preferredDays","preferredStartTime","active","updatedAt")
           VALUES ($1,$2,$3,$4,$5,TRUE,CURRENT_TIMESTAMP)
           RETURNING "id"`,
          [socialAccountId, placement, postsPerWeek, preferredDays, preferredStartTime]
        );
        cadenceRuleId = cadenceResult.rows[0].id;
      } else {
        await client.query(
          `UPDATE "CadenceRule"
           SET "postsPerWeek" = $2,
               "preferredDays" = $3,
               "preferredStartTime" = $4,
               "active" = TRUE,
               "updatedAt" = CURRENT_TIMESTAMP
           WHERE "id" = $1`,
          [cadenceRuleId, postsPerWeek, preferredDays, preferredStartTime]
        );
      }

      await client.query("COMMIT");

      return json(200, {
        ok: true,
        message: "Planner social account and cadence rule are ready",
        brandSlug,
        socialAccountId,
        cadenceRuleId,
        destination,
        accountName,
        placement,
        publishingMode,
        postsPerWeek,
        preferredDays,
        preferredStartTime
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } catch (error) {
    console.error("[planner-account-config] failed", error);
    return json(500, {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown planner account configuration error"
    });
  } finally {
    if (client) {
      try { await client.end(); } catch {}
    }
  }
}


function safeUploadFilename(name = "asset") {
  return String(name)
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 180) || "asset";
}

function slugifyName(value = "") {
  return String(value)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 120);
}

function uploadDestinationNames(values) {
  const map = {
    instagram: "instagram",
    facebook: "facebook",
    tiktok: "tiktok",
    youtube: "youtube",
    linkedin: "linkedin",
    x: "x",
    website: "website",
    rss: "rss"
  };
  return (Array.isArray(values) ? values : [])
    .map((value) => map[String(value).trim().toLowerCase()])
    .filter(Boolean);
}

function mmddFromDateString(value) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return null;
  return Number(String(value).slice(5, 7) + String(value).slice(8, 10));
}

async function presignDirectUploads(event) {
  try {
    const bucket = process.env.ASSET_UPLOAD_BUCKET;
    if (!bucket) {
      return json(500, { ok: false, error: "ASSET_UPLOAD_BUCKET is not configured" });
    }

    const body = parseJsonBody(event);
    const brandSlug = String(body.brandSlug || "").trim().toLowerCase();
    const files = Array.isArray(body.files) ? body.files : [];

    if (!brandSlug || !files.length) {
      return json(400, { ok: false, error: "brandSlug and files are required" });
    }

    if (files.length > 100) {
      return json(400, { ok: false, error: "Maximum 100 files per intake batch" });
    }

    const datePrefix = new Date().toISOString().slice(0, 10);
    const uploads = [];

    for (const file of files) {
      const name = safeUploadFilename(file?.name);
      const contentType = String(file?.type || "application/octet-stream");
      const size = Number(file?.size || 0);

      if (!name || !size) {
        return json(400, { ok: false, error: "Each file requires name and size" });
      }

      const key = `direct/${brandSlug}/${datePrefix}/${randomUUID()}-${name}`;
      const command = new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        ContentType: contentType
      });

      const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 900 });
      uploads.push({ key, uploadUrl, contentType, size, name: file.name });
    }

    return json(200, {
      ok: true,
      bucket,
      expiresInSeconds: 900,
      uploads
    });
  } catch (error) {
    console.error("[direct-upload-presign] failed", error);
    return json(500, {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown direct upload presign error"
    });
  }
}

async function completeDirectUploads(event) {
  let client;
  try {
    const bucket = process.env.ASSET_UPLOAD_BUCKET;
    if (!bucket) {
      return json(500, { ok: false, error: "ASSET_UPLOAD_BUCKET is not configured" });
    }

    const body = parseJsonBody(event);
    const brandSlug = String(body.brandSlug || "").trim().toLowerCase();
    const files = Array.isArray(body.files) ? body.files : [];
    const metadata = body.metadata && typeof body.metadata === "object" ? body.metadata : {};
    const mode = body.mode === "raw" ? "raw" : "ready";

    if (!brandSlug || !files.length) {
      return json(400, { ok: false, error: "brandSlug and files are required" });
    }

    client = await connectDatabase();

    const brandResult = await client.query(
      'SELECT "id" FROM "Brand" WHERE "slug" = $1 AND "status" = $2 LIMIT 1',
      [brandSlug, "active"]
    );
    const brandId = brandResult.rows[0]?.id;
    if (!brandId) return json(404, { ok: false, error: "Active brand not found" });

    let collectionId = null;
    if (String(metadata.collection || "").trim()) {
      const name = String(metadata.collection).trim();
      const slug = slugifyName(name);
      const result = await client.query(
        `INSERT INTO "Collection" ("brandId","name","slug","updatedAt")
         VALUES ($1,$2,$3,CURRENT_TIMESTAMP)
         ON CONFLICT ("brandId","slug")
         DO UPDATE SET "name" = EXCLUDED."name", "updatedAt" = CURRENT_TIMESTAMP
         RETURNING "id"`,
        [brandId, name, slug]
      );
      collectionId = result.rows[0]?.id || null;
    }

    let campaignId = null;
    if (String(metadata.campaign || "").trim()) {
      const name = String(metadata.campaign).trim();
      const slug = slugifyName(name);
      const result = await client.query(
        `INSERT INTO "Campaign" ("brandId","name","slug","updatedAt")
         VALUES ($1,$2,$3,CURRENT_TIMESTAMP)
         ON CONFLICT ("brandId","slug")
         DO UPDATE SET "name" = EXCLUDED."name", "updatedAt" = CURRENT_TIMESTAMP
         RETURNING "id"`,
        [brandId, name, slug]
      );
      campaignId = result.rows[0]?.id || null;
    }

    const allowedDestinations = uploadDestinationNames(metadata.allowedDestinations);
    const approvalStatus = metadata.sendToApprovalQueue ? "needs_review" : "approved";
    const eligibilityMode = metadata.eligibilityMode === "window" ? "window" : "evergreen";
    const repeatAnnually = Boolean(metadata.repeatAnnually);

    let eligibilityType = "evergreen";
    let eligibleFrom = null;
    let eligibleUntil = null;
    let annualFromMmdd = null;
    let annualUntilMmdd = null;

    if (eligibilityMode === "window" && repeatAnnually) {
      eligibilityType = "annual";
      annualFromMmdd = mmddFromDateString(metadata.windowStart);
      annualUntilMmdd = mmddFromDateString(metadata.windowEnd);
    } else if (eligibilityMode === "window") {
      eligibilityType = "one_time";
      eligibleFrom = metadata.windowStart || null;
      eligibleUntil = metadata.windowEnd || null;
    }

    const inserted = [];

    for (const file of files) {
      const key = String(file?.key || "");
      const filename = String(file?.name || "").trim();
      const contentType = String(file?.type || "application/octet-stream");
      const size = Number(file?.size || 0);
      const kind = assetKindFromName(filename);

      if (!key.startsWith(`direct/${brandSlug}/`) || !filename || !kind) {
        return json(400, { ok: false, error: `Invalid completed upload: ${filename || key}` });
      }

      await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));

      const existingAsset = await client.query(
        `SELECT "id","filename","ingestStatus","approvalStatus"
         FROM "Asset"
         WHERE "brandId" = $1
           AND "sourceType" = 'direct_upload'
           AND "sourceExternalId" = $2
         LIMIT 1`,
        [brandId, key]
      );
      if (existingAsset.rows[0]) {
        inserted.push(existingAsset.rows[0]);
        continue;
      }

      const sourceMetadata = JSON.stringify({
        bucket,
        key,
        contentType,
        directUpload: true
      });

      const result = await client.query(
        `INSERT INTO "Asset" (
           "brandId","collectionId","campaignId","sourceType","sourceExternalId","sourceUrl","sourceMetadata",
           "filename","mimeType","fileSizeBytes","kind","ingestStatus","enrichmentStatus","approvalStatus",
           "topic","creativeFamily","creatorNote","priority","eligibilityType","eligibleFrom","eligibleUntil",
           "annualFromMmdd","annualUntilMmdd","allowedDestinations","firstApprovedAt","updatedAt"
         )
         VALUES (
           $1,$2,$3,'direct_upload',$4,$5,$6::jsonb,
           $7,$8,$9,$10::"AssetKind",$11::"IngestStatus",$12::"EnrichmentStatus",$13::"ApprovalStatus",
           $14,$15,$16,$17,$18::"EligibilityType",$19::date,$20::date,
           $21,$22,$23,
           CASE WHEN $13 = 'approved' AND $11 = 'ready' THEN CURRENT_TIMESTAMP ELSE NULL END,
           CURRENT_TIMESTAMP
         )
         ON CONFLICT DO NOTHING
         RETURNING "id","filename","ingestStatus","approvalStatus"`,
        [
          brandId,
          collectionId,
          campaignId,
          key,
          `s3://${bucket}/${key}`,
          sourceMetadata,
          filename,
          contentType,
          String(size),
          kind,
          mode === "raw" ? "raw" : "ready",
          mode === "raw" ? "pending" : "reviewed",
          approvalStatus,
          String(metadata.topic || "").trim() || null,
          String(metadata.creativeFamily || "").trim() || null,
          String(metadata.creatorNote || "").trim() || null,
          String(metadata.priority || "normal"),
          eligibilityType,
          eligibleFrom,
          eligibleUntil,
          annualFromMmdd,
          annualUntilMmdd,
          allowedDestinations
        ]
      );

      if (result.rows[0]) inserted.push(result.rows[0]);
    }

    return json(200, {
      ok: true,
      created: inserted.length,
      mode,
      assets: inserted,
      message: mode === "raw"
        ? "Direct uploads saved as raw assets"
        : "Direct uploads ingested and marked ready"
    });
  } catch (error) {
    console.error("[direct-upload-complete] failed", error);
    return json(500, {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown direct upload completion error"
    });
  } finally {
    if (client) {
      try { await client.end(); } catch {}
    }
  }
}

async function proxyDropboxWrite(event) {
  const body = parseJsonBody(event);
  const action = String(body.action || event.action || "");
  const brand = String(body.brand || "");
  const root = DROPBOX_BRAND_ROOTS.find(([slug]) => slug === brand)?.[1];
  if (!root) return json(400,{ok:false,error:"Invalid brand"});
  const path = String(body.path || root).replace(/\\/g,"/").replace(/\/+$/,"");
  if (path.toLowerCase() !== root.toLowerCase() && !path.toLowerCase().startsWith(root.toLowerCase()+"/"))
    return json(403,{ok:false,error:"Folder outside brand root"});
  const name = String(action === "create-brand-folder" ? body.name || "" : body.filename || "").trim();
  if (!name || name.length > 180 || /[\\/\x00-\x1f]/.test(name) || name === "." || name === "..")
    return json(400,{ok:false,error:"Invalid folder or file name"});
  const functionName = process.env.DROPBOX_SYNC_FUNCTION_NAME;
  if (!functionName) return json(503,{ok:false,error:"Dropbox sync Lambda not configured"});
  try {
    const invocation = await lambdaInvoker.send(new InvokeCommand({
      FunctionName:functionName,InvocationType:"RequestResponse",
      Payload:Buffer.from(JSON.stringify({action,brand,path,name,filename:name}))
    }));
    if (invocation.FunctionError) throw new Error("Dropbox Lambda invocation failed");
    const result = JSON.parse(Buffer.from(invocation.Payload || []).toString("utf8"));
    return typeof result.statusCode === "number" ? result : json(502,{ok:false,error:"Invalid Dropbox Lambda response"});
  }catch(error){return json(502,{ok:false,error:error instanceof Error?error.message:"Dropbox write unavailable"});}
}

async function browseDropboxFolders(event) {
  const body = parseJsonBody(event);
  const brand = String(body.brand || "");
  const root = DROPBOX_BRAND_ROOTS.find(([slug]) => slug === brand)?.[1];
  if (!root) return json(400, { ok: false, error: "Invalid brand" });
  const path = String(body.path || root).replace(/\\/g, "/").replace(/\/+$/, "");
  if (path.toLowerCase() !== root.toLowerCase() &&
      !path.toLowerCase().startsWith(root.toLowerCase() + "/"))
    return json(403, { ok: false, error: "Outside brand Dropbox root" });
  const functionName = process.env.DROPBOX_SYNC_FUNCTION_NAME;
  if (!functionName) return json(503, { ok: false, error: "DROPBOX_SYNC_FUNCTION_NAME is not configured" });
  try {
    const invocation = await lambdaInvoker.send(new InvokeCommand({
      FunctionName: functionName,
      InvocationType: "RequestResponse",
      Payload: Buffer.from(JSON.stringify({ action: "list-brand-folders", brand, path }))
    }));
    if (invocation.FunctionError)
      throw new Error("Dropbox sync Lambda invocation failed");
    const raw = Buffer.from(invocation.Payload || []).toString("utf8");
    const result = JSON.parse(raw);
    return result && typeof result.statusCode === "number"
      ? result
      : json(502, { ok: false, error: "Unexpected Dropbox sync Lambda response" });
  } catch (error) {
    return json(502, { ok: false, error: error instanceof Error ? error.message : "Dropbox folder proxy unavailable" });
  }
}

// DEV: Confirm a Dropbox file by its server-retrieved ID, then register it in Brand OS.
// Never trust a client-supplied file ID or size; Dropbox is the authority.
async function completeDropboxUpload(event, registerExisting = false){
 let client;
 try {
  const body=parseJsonBody(event);
  const brandSlug=String(body.brandSlug||"").trim().toLowerCase();
  const root=DROPBOX_BRAND_ROOTS.find(([slug])=>slug===brandSlug)?.[1];
  if(!root || (registerExisting && brandSlug===LIBRARY_SLUG)) return json(400,{ok:false,error:"Invalid brand"});
  const path=String(body.path||"").replace(/\\/g,"/");
  if(!path.toLowerCase().startsWith(root.toLowerCase()+"/")) return json(403,{ok:false,error:"File outside brand root"});
  const metadata=body.metadata&&typeof body.metadata==="object"?body.metadata:{};
  const mode=body.mode==="raw"?"raw":"ready";
  if (registerExisting && body.confirmed!==true)
    return json(400,{ok:false,error:"Explicit confirmation required"});
  if (registerExisting && path.slice(1).split("/").some(part => !part || part==="." || part===".." || part.includes("\0")))
    return json(400,{ok:false,error:"Unsafe Dropbox path"});
  if(!process.env.DROPBOX_SYNC_FUNCTION_NAME)return json(503,{ok:false,error:"Dropbox sync Lambda unavailable"});
  const response=await lambdaInvoker.send(new InvokeCommand({FunctionName:process.env.DROPBOX_SYNC_FUNCTION_NAME,InvocationType:"RequestResponse",Payload:Buffer.from(JSON.stringify({action:"verify-brand-upload",brand:brandSlug,path}))}));
  if(response.FunctionError)return json(502,{ok:false,error:"Dropbox verification Lambda failed"});
  const verification=JSON.parse(Buffer.from(response.Payload||[]).toString("utf8"));
  if(verification.statusCode!==200)return verification;
  const verified=JSON.parse(verification.body||"{}");
  if (registerExisting && (typeof verified.path !== "string" ||
      verified.path.toLowerCase() !== path.toLowerCase())) {
    return json(409,{ok:false,error:"Dropbox resolved a different file path"});
  }
  const filename=String(verified.name||"");
  const kind=assetKindFromName(filename);
  if(!verified.id||!kind)return json(400,{ok:false,error:"Dropbox file cannot be registered"});
  client=await connectDatabase();
  const brand=await client.query('SELECT "id" FROM "Brand" WHERE "slug"=$1 AND "status"=$2 LIMIT 1',[brandSlug,"active"]);
  const brandId=brand.rows[0]?.id;
  if(!brandId)return json(404,{ok:false,error:"Active brand not found"});
  return await withDropboxIdentityTransaction(client, verified.id, brandId, async (existing) => {
    const reuse = (asset) => json(200,{ok:true,created:0,alreadyRegistered:true,asset,path:verified.path,dropboxFileId:verified.id});
    if (existing) return reuse(existing);

    const mimeType = kind==="document"?"application/pdf":kind+"/"+filename.split(".").pop().toLowerCase();
    const sourceMetadata = JSON.stringify({
      dropboxFileId:verified.id,rev:verified.rev,contentHash:verified.contentHash,
      source:"direct_dropbox",path:verified.path
    });
    let result;
    if (registerExisting) {
      const guard = await getDropboxIdentityGuard(client);
      if (!guard.uniquenessIndexValid || !guard.identityCheckValidated) {
        return json(503,{ok:false,error:"Dropbox identity migration is required before creating assets"});
      }
      const fields = normalizeBulkMetadata(metadata);
      // Dean, 2026-12-10: a file registered on purpose (by the owner or a client, through ChatGPT/Claude) is final, so it is
      // approved and planner-ready at once (approved + ready + firstApprovedAt), like tag-assets markApproved. No review queue.
      result = await client.query(`INSERT INTO "Asset" (
        "brandId","sourceType","sourceExternalId","sourceUrl","sourcePath","sourcePathLower","sourceMetadata",
        "filename","mimeType","fileSizeBytes","kind","ingestStatus","enrichmentStatus","approvalStatus",
        "title","topic","contentGroup","creativeFamily","creativeNotes","tags","priority","contentHash","firstApprovedAt","updatedAt")
        VALUES ($1,'dropbox',$2,$3,$3,lower($3),$4::jsonb,$5,$6,$7,$8::"AssetKind",'ready','reviewed','approved',
                $9,$10,$11,$12,$13,$14,$15,$16,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
        ON CONFLICT ((COALESCE("sourceExternalId", "sourceFileId"))) WHERE "sourceType" = 'dropbox'
        DO NOTHING RETURNING "id","filename","ingestStatus","approvalStatus","enrichmentStatus"`,[
        brandId,verified.id,verified.path,sourceMetadata,filename,mimeType,String(verified.size),kind,
        fields.title ?? null,fields.topic ?? null,fields.contentGroup ?? null,fields.creativeFamily ?? null,
        fields.creativeNotes ?? null,fields.tags ?? [],fields.priority ?? "normal",verified.contentHash ?? null
      ]);
    } else {
      const approvalStatus=metadata.sendToApprovalQueue?"needs_review":"approved";
      const eligibilityMode=metadata.eligibilityMode==="window"?"window":"evergreen";
      const repeatAnnually=Boolean(metadata.repeatAnnually);
      let eligibilityType="evergreen",eligibleFrom=null,eligibleUntil=null,annualFromMmdd=null,annualUntilMmdd=null;
      if(eligibilityMode==="window"&&repeatAnnually){eligibilityType="annual";annualFromMmdd=mmddFromDateString(metadata.windowStart);annualUntilMmdd=mmddFromDateString(metadata.windowEnd);}
      else if(eligibilityMode==="window"){eligibilityType="one_time";eligibleFrom=metadata.windowStart||null;eligibleUntil=metadata.windowEnd||null;}
      result=await client.query(`INSERT INTO "Asset" (
        "brandId","sourceType","sourceExternalId","sourceUrl","sourcePath","sourcePathLower","sourceMetadata","filename","mimeType","fileSizeBytes","kind","ingestStatus","enrichmentStatus","approvalStatus","topic","creativeFamily","creatorNote","priority","eligibilityType","eligibleFrom","eligibleUntil","annualFromMmdd","annualUntilMmdd","allowedDestinations","firstApprovedAt","updatedAt")
        VALUES ($1,'dropbox',$2,$3,$3,lower($3),$4::jsonb,$5,$6,$7,$8::"AssetKind",$9::"IngestStatus",$10::"EnrichmentStatus",$11::"ApprovalStatus",$12,$13,$14,$15,$16::"EligibilityType",$17::date,$18::date,$19,$20,$21,CASE WHEN $11='approved' AND $9='ready' THEN CURRENT_TIMESTAMP ELSE NULL END,CURRENT_TIMESTAMP)
        ON CONFLICT DO NOTHING RETURNING "id","filename","ingestStatus","approvalStatus","enrichmentStatus"`,[
         brandId,verified.id,verified.path,sourceMetadata,filename,
         mimeType,String(verified.size),kind,
         mode==="raw"?"raw":"ready",mode==="raw"?"pending":"reviewed",approvalStatus,
         String(metadata.topic||"").trim()||null,String(metadata.creativeFamily||"").trim()||null,String(metadata.creatorNote||"").trim()||null,String(metadata.priority||"normal"),eligibilityType,eligibleFrom,eligibleUntil,annualFromMmdd,annualUntilMmdd,uploadDestinationNames(metadata.allowedDestinations)
      ]);
    }
    if (!result.rows[0]) {
      const concurrent = await findDropboxAsset(client,verified.id,brandId);
      if (concurrent) return reuse(concurrent);
      return json(409,{ok:false,error:"Asset insert collided with an unrelated constraint"});
    }
    return json(200,{ok:true,created:1,asset:result.rows[0],path:verified.path,dropboxFileId:verified.id,mode:registerExisting?"raw":mode});
  });
 }catch(error){console.error("[complete-dropbox-upload] failed",error);return json(error instanceof DropboxIdentityConflict ? 409 : 500,{ok:false,error:error instanceof Error?error.message:"Dropbox registration failed"});}
 finally{if(client){try{await client.end();}catch{}}}
}


export const handler = async (event = {}) => {
  // IAM-only one-record repair, never exposed through HTTP or MCP.
  if(event.action === "repair-claude-title-test-status" && !event.requestContext && !event.rawPath && !event.path) return repairClaudeTestStatus(connectDatabase,json);
  // IAM-only Dropbox brands/ cutover (dry-run unless mode:"apply"); never exposed through HTTP or MCP.
  if(event.action === "migrate-dropbox-brand-roots-20261017" && !event.requestContext && !event.rawPath && !event.path) return runBrandRootMigration(event,connectDatabase,json);
  // IAM-only one-time brand media reset (dry-run unless mode:"apply"); never exposed through HTTP or MCP.
  if(event.action === "reset-brand-media-20261017" && !event.requestContext && !event.rawPath && !event.path) return runBrandMediaReset(event,connectDatabase,json);
  // IAM-only Planner V2: configure rules/accounts, plan a Mon–Sun week (preview unless mode:"apply"), approve a whole week, or 4 weeks with plan-month / approve-month.
  const iamOnly = !event.requestContext && !event.rawPath && !event.path;
  if (iamOnly && event.action === "configure-planner-brand") return configurePlannerBrand(event, connectDatabase, json);
  if (iamOnly && event.action === "plan-week") return runPlanWeek(event, connectDatabase, json);
  if (iamOnly && event.action === "approve-week") return approvePlannerWeek(event, connectDatabase, json);
  // IAM-only: clamp a brand's posting windows and re-spread its unpublished planned/approved posts (preview unless mode:"apply").
  if (iamOnly && event.action === "set-posting-window") return setPostingWindow(event, connectDatabase, json);
  // Month = 4 weeks planned in sequence; approve-month approves all of them at once.
  if (iamOnly && event.action === "plan-month") return runPlanWeeks({ weeks: 4, ...event }, connectDatabase, json);
  if (iamOnly && event.action === "approve-month") return approvePlannerWeek({ weeks: 4, ...event }, connectDatabase, json);
  // IAM-only: record a milestone the database can't see yet (developer app review, OAuth) for the /status/connections feed.
  // IAM-only publishing loop, called by the YouTube upload worker every 15 minutes.
  if (iamOnly && ["planner-tick", "claim-due-posts", "finish-post", "record-login-checks", "requeue-failed", "gmb-mix"].includes(event.action)) return handlePlannerOps(event, connectDatabase, json);
  if (iamOnly && event.action === "set-platform-milestone") return setPlatformMilestone(event, connectDatabase, json);
  // IAM-only: a token worker renewed an account's token (Threads every ~30 days); move its reconnect countdown.
  if (iamOnly && event.action === "set-token-expiry") return setTokenExpiry(event, connectDatabase, json);
  // IAM-only: correct a social account's display name (matched on its old name).
  if (iamOnly && event.action === "rename-social-account") return renameSocialAccount(event, connectDatabase, json);
  // IAM-only, read-only: which brand holds which external account id (diagnosing "already connected to another brand").
  if (iamOnly && event.action === "list-social-accounts") return listSocialAccounts(event, connectDatabase, json);
  // IAM-only shared audio library setup (dry-run unless mode:"apply"); never exposed through HTTP or MCP.
  if(event.action === "setup-shared-audio-library-20261017" && !event.requestContext && !event.rawPath && !event.path) return runSharedAudioLibrarySetup(event,connectDatabase,json);
  // IAM-only shared stock graphics root + tagging (dry-run unless mode:"apply"); never exposed through HTTP or MCP.
  if(event.action === "setup-shared-stock-graphics-20261101" && !event.requestContext && !event.rawPath && !event.path) return runSharedStockGraphicsSetup(event,connectDatabase,json);
  if(event.action === "tag-shared-stock-graphics-20261101" && !event.requestContext && !event.rawPath && !event.path) return runSharedStockGraphicsTagging(event,connectDatabase,json);
  if(event.action === "add-sector-match-tag-20261103" && !event.requestContext && !event.rawPath && !event.path) return runAddSectorMatchTag(event,connectDatabase,json);
  if(event.action === "backfill-product-links-20261106" && !event.requestContext && !event.rawPath && !event.path) return runBackfillProductLinks(event,connectDatabase,json);
  if(event.action === "list-untagged-assets-20261103" && !event.requestContext && !event.rawPath && !event.path) return runListUntaggedAssets(event,connectDatabase,json);
  if(event.action === "link-tiktok-versions-20261230" && !event.requestContext && !event.rawPath && !event.path) return runLinkTiktokVersions(event,connectDatabase,json);
  if(event.action === "tag-assets-20261103" && !event.requestContext && !event.rawPath && !event.path) return runTagAssets(event,connectDatabase,json);
  if(event.action === "retire-assets-20261104" && !event.requestContext && !event.rawPath && !event.path) return runRetireAssets(event,connectDatabase,json);
  // IAM-only: add the 'document' (PDF) asset kind (dry-run unless mode:"apply").
  if(event.action === "setup-document-asset-kind-20261029" && !event.requestContext && !event.rawPath && !event.path) return runDocumentAssetKindSetup(event,connectDatabase,json);
  // IAM-only: fold duplicate connected rows of one login into one (dry-run unless mode:"apply").
  if(event.action === "merge-duplicate-accounts-20261031" && !event.requestContext && !event.rawPath && !event.path) return mergeDuplicateAccounts(event,connectDatabase,json);
  // IAM-only: create a brand row (dry-run unless mode:"apply").
  if(event.action === "create-brand-20261031" && !event.requestContext && !event.rawPath && !event.path) return createBrand(event,connectDatabase,json);
  if(event.action === "retire-brand-20261210" && !event.requestContext && !event.rawPath && !event.path) return retireBrand(event,connectDatabase,json);
  // IAM-only: create the Elettro MultiCam tables (dry-run unless mode:"apply").
  if (event.action === "refill-carousel-slides-20261107" && !event.requestContext && !event.rawPath && !event.path) return runCarouselRefill(event, connectDatabase, json);
  if (event.action === "setup-link-tracking-20261107" && !event.requestContext && !event.rawPath && !event.path) return runLinkTrackingSetup(event, connectDatabase, json);
  // IAM-only post metrics (docs/ANALYTICS-SPEC.md phase A): table setup, the posts still lacking a snapshot, and saving snapshots.
  if (event.action === "setup-post-metrics-20261107" && !event.requestContext && !event.rawPath && !event.path) return runPostMetricsSetup(event, connectDatabase, json);
  if (event.action === "list-post-metrics-due-20261107" && !event.requestContext && !event.rawPath && !event.path) return runListPostMetricsDue(event, connectDatabase, json);
  if (event.action === "list-post-metrics-20261108" && !event.requestContext && !event.rawPath && !event.path) return runListPostMetrics(event, connectDatabase, json);
  if (event.action === "reset-asset-cooldown-20261109" && !event.requestContext && !event.rawPath && !event.path) return runResetAssetCooldown(event, connectDatabase, json);
  if (event.action === "recompute-youtube-metrics-20261108" && !event.requestContext && !event.rawPath && !event.path) return runRecomputeYoutubeMetrics(event, connectDatabase, json);
  if (event.action === "setup-planner-changes-20261108" && !event.requestContext && !event.rawPath && !event.path) return runPlannerChangesSetup(event, connectDatabase, json);
  if (event.action === "refresh-planner-changes-20261108" && !event.requestContext && !event.rawPath && !event.path) return runRefreshChanges(event, connectDatabase, json);
  if (event.action === "set-time-tests-20261108" && !event.requestContext && !event.rawPath && !event.path) return runSetTimeTests(event, connectDatabase, json);
  if (event.action === "performance-20261108" && !event.requestContext && !event.rawPath && !event.path) return runPerformance(event, connectDatabase, json);
  if (event.action === "record-post-metrics-20261107" && !event.requestContext && !event.rawPath && !event.path) return runRecordPostMetrics(event, connectDatabase, json);
  if(event.action === "setup-multicam-tables-20261101" && !event.requestContext && !event.rawPath && !event.path) return runMultiCamSetup(event,connectDatabase,json);
  if(event.action === "recode-multicam-sessions-20261211" && !event.requestContext && !event.rawPath && !event.path) return runMultiCamRecode(event,connectDatabase,json);
  const requestPath =
    event?.rawPath ||
    event?.requestContext?.http?.path ||
    event?.path ||
    "";

  // Public, read-only: connection race feed for elettro.com/dash (counts only).
  if (requestPath === "/status/connections" && (event?.requestContext?.http?.method || "GET") === "GET") return handleConnectionStatus(connectDatabase);
  // Public, read-only: the 1000-post race (counts per brand and network) for elettro.com/dash.
  if (requestPath === "/status/posts" && (event?.requestContext?.http?.method || "GET") === "GET") return handlePostRace(connectDatabase, feedResponse);
  if (requestPath === "/status/assets" && (event?.requestContext?.http?.method || "GET") === "GET") return handleAssetFeed(connectDatabase, feedResponse);
  // Stream Deck keys: fire a worker tick now. Its own token (x-elettro-deck-key) is checked inside, so it sits before the shared-key gate.
  if (requestPath === "/ops/tick") return handleOpsTick(event, json);
  // Everything else over HTTP needs the shared connect key (deny by default); see api-gate.mjs.
  const gated = gateHttp(event, requestPath, json);
  if (gated) return gated;
  if (
    event?.action === "ingest-dropbox-page" ||
    requestPath === "/dropbox/ingest-page"
  ) {
    return ingestDropboxPage(event);
  }

  if (event?.action === "backfill-folder-hints") {
    return backfillFolderHints(event);
  }

  if (event?.action === "migrate-publication-foundation") {
    let client;
    try {
      client = await connectDatabase();
      await client.query("BEGIN");
      try {
        await client.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');

        await client.query(`
          CREATE TABLE IF NOT EXISTS "SocialAccount" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            "brandId" UUID NOT NULL REFERENCES "Brand"("id") ON DELETE CASCADE,
            "destination" TEXT NOT NULL,
            "accountName" TEXT NOT NULL,
            "externalAccountId" TEXT,
            "publishingMode" TEXT NOT NULL DEFAULT 'handoff',
            "timezone" TEXT NOT NULL DEFAULT 'America/New_York',
            "status" TEXT NOT NULL DEFAULT 'active',
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `);
        await client.query('CREATE INDEX IF NOT EXISTS "SocialAccount_brandId_destination_status_idx" ON "SocialAccount"("brandId","destination","status")');

        await client.query(`
          CREATE TABLE IF NOT EXISTS "CadenceRule" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            "socialAccountId" UUID NOT NULL REFERENCES "SocialAccount"("id") ON DELETE CASCADE,
            "placement" TEXT NOT NULL,
            "postsPerWeek" INTEGER NOT NULL DEFAULT 0,
            "preferredDays" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
            "preferredStartTime" TEXT,
            "preferredEndTime" TEXT,
            "active" BOOLEAN NOT NULL DEFAULT TRUE,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `);
        await client.query('CREATE INDEX IF NOT EXISTS "CadenceRule_socialAccountId_active_idx" ON "CadenceRule"("socialAccountId","active")');

        await client.query(`
          CREATE TABLE IF NOT EXISTS "ScheduledPost" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            "brandId" UUID NOT NULL REFERENCES "Brand"("id") ON DELETE CASCADE,
            "socialAccountId" UUID NOT NULL REFERENCES "SocialAccount"("id") ON DELETE CASCADE,
            "assetId" UUID NOT NULL REFERENCES "Asset"("id") ON DELETE CASCADE,
            "placement" TEXT NOT NULL,
            "scheduledFor" TIMESTAMP(3) NOT NULL,
            "status" TEXT NOT NULL DEFAULT 'planned',
            "generatedTitle" TEXT,
            "generatedCaption" TEXT,
            "generatedHashtags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
            "selectionReason" TEXT,
            "scoreBreakdown" JSONB NOT NULL DEFAULT '{}'::JSONB,
            "publishingMode" TEXT NOT NULL DEFAULT 'handoff',
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `);
        await client.query('CREATE INDEX IF NOT EXISTS "ScheduledPost_brandId_scheduledFor_status_idx" ON "ScheduledPost"("brandId","scheduledFor","status")');
        await client.query('CREATE INDEX IF NOT EXISTS "ScheduledPost_socialAccountId_scheduledFor_idx" ON "ScheduledPost"("socialAccountId","scheduledFor")');
        await client.query('CREATE INDEX IF NOT EXISTS "ScheduledPost_assetId_scheduledFor_idx" ON "ScheduledPost"("assetId","scheduledFor")');

        await client.query(`
          CREATE TABLE IF NOT EXISTS "PublicationLedger" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            "brandId" UUID NOT NULL REFERENCES "Brand"("id") ON DELETE CASCADE,
            "socialAccountId" UUID NOT NULL REFERENCES "SocialAccount"("id") ON DELETE CASCADE,
            "assetId" UUID NOT NULL REFERENCES "Asset"("id") ON DELETE RESTRICT,
            "scheduledPostId" UUID REFERENCES "ScheduledPost"("id") ON DELETE SET NULL,
            "destination" TEXT NOT NULL,
            "placement" TEXT NOT NULL,
            "publishedAt" TIMESTAMP(3) NOT NULL,
            "method" TEXT NOT NULL,
            "externalPostId" TEXT,
            "externalUrl" TEXT,
            "assetFilenameSnapshot" TEXT NOT NULL,
            "contentGroupSnapshot" TEXT,
            "creativeFamilySnapshot" TEXT,
            "campaignSnapshot" TEXT,
            "topicSnapshot" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `);
        await client.query('CREATE INDEX IF NOT EXISTS "PublicationLedger_assetId_publishedAt_idx" ON "PublicationLedger"("assetId","publishedAt")');
        await client.query('CREATE INDEX IF NOT EXISTS "PublicationLedger_brandId_publishedAt_idx" ON "PublicationLedger"("brandId","publishedAt")');
        await client.query('CREATE INDEX IF NOT EXISTS "PublicationLedger_socialAccountId_publishedAt_idx" ON "PublicationLedger"("socialAccountId","publishedAt")');
        await client.query('CREATE INDEX IF NOT EXISTS "PublicationLedger_destination_publishedAt_idx" ON "PublicationLedger"("destination","publishedAt")');

        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }

      return json(200, {
        ok: true,
        message: "Publication history foundation is ready",
        tables: ["SocialAccount", "CadenceRule", "ScheduledPost", "PublicationLedger"]
      });
    } catch (error) {
      console.error("[publication-foundation-migration] failed", error);
      return json(500, {
        ok: false,
        error: error instanceof Error ? error.message : "Unknown publication foundation migration error"
      });
    } finally {
      if (client) {
        try { await client.end(); } catch {}
      }
    }
  }

  if (event?.action === "migrate-asset-commerce-links") {
    let client;
    try {
      client = await connectDatabase();
      await client.query('ALTER TABLE "Asset" ADD COLUMN IF NOT EXISTS "commerceLinks" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[]');
      return json(200, { ok: true, message: "Asset commerce links column is ready" });
    } catch (error) {
      console.error("[asset-commerce-links-migration] failed", error);
      return json(500, {
        ok: false,
        error: error instanceof Error ? error.message : "Unknown asset commerce links migration error"
      });
    } finally {
      if (client) {
        try { await client.end(); } catch {}
      }
    }
  }

  if (event?.action === "migrate-asset-tags") {
    let client;
    try {
      client = await connectDatabase();
      await client.query('ALTER TABLE "Asset" ADD COLUMN IF NOT EXISTS "tags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[]');
      return json(200, { ok: true, message: "Asset tags column is ready" });
    } catch (error) {
      console.error("[asset-tags-migration] failed", error);
      return json(500, {
        ok: false,
        error: error instanceof Error ? error.message : "Unknown asset tags migration error"
      });
    } finally {
      if (client) {
        try { await client.end(); } catch {}
      }
    }
  }



  // "Connect YouTube": the web app forwards Google's one-time code with the shared connect key.
  if (requestPath === "/connections/youtube/complete" && event?.requestContext?.http?.method === "POST") {
    return completeYoutubeConnect(event, parseJsonBody(event), connectDatabase, json);
  }

  // "Connect Google Business Profile": same flow as YouTube, one profile per brand.
  if (requestPath === "/connections/gmb/complete" && event?.requestContext?.http?.method === "POST") {
    return completeGmbConnect(event, parseJsonBody(event), connectDatabase, json);
  }

  // Planner page (owner only): view a week, edit cadence, approve, or ask the next tick to re-plan.
  if (requestPath === "/planner" && event?.requestContext?.http?.method === "POST") {
    return handlePlannerWeb(event, parseJsonBody(event), connectDatabase, json);
  }

  // "Connect LinkedIn": same handshake; the token expires, so the row carries tokenExpiresAt.
  if (requestPath === "/connections/linkedin/complete" && event?.requestContext?.http?.method === "POST") {
    return completeLinkedinConnect(event, parseJsonBody(event), connectDatabase, json);
  }

  // "Connect Mastodon": same handshake; Mastodon tokens never expire, so the row has no tokenExpiresAt.
  if (requestPath === "/connections/mastodon/complete" && event?.requestContext?.http?.method === "POST") {
    return completeMastodonConnect(event, parseJsonBody(event), connectDatabase, json);
  }
  // "Connect Substack": the web app checked the pasted session cookie; the cookie is stored in Secrets Manager.
  if (requestPath === "/connections/substack/complete" && event?.requestContext?.http?.method === "POST") {
    return completeSubstackConnect(event, parseJsonBody(event), connectDatabase, json);
  }

  // "Connect Meta": same handshake; one Facebook Page per brand plus the Instagram account linked to it.
  if (requestPath === "/connections/meta/complete" && event?.requestContext?.http?.method === "POST") {
    return completeMetaConnect(event, parseJsonBody(event), connectDatabase, json);
  }

  // "Connect Threads": same handshake; one Threads profile per brand, 60-day token with an expiry date.
  if (requestPath === "/connections/threads/complete" && event?.requestContext?.http?.method === "POST") {
    return completeThreadsConnect(event, parseJsonBody(event), connectDatabase, json);
  }

  // "Connect Bluesky": same handshake; the web app runs the AT Protocol OAuth and sends the saved session.
  if (requestPath === "/connections/bluesky/complete" && event?.requestContext?.http?.method === "POST") {
    return completeBlueskyConnect(event, parseJsonBody(event), connectDatabase, json);
  }

  // "Connect X": same handshake; the tokens are kept in Secrets Manager and refreshed by the web app, so the row has no tokenExpiresAt.
  if (requestPath === "/connections/x/complete" && event?.requestContext?.http?.method === "POST") {
    return completeXConnect(event, parseJsonBody(event), connectDatabase, json);
  }

  // "Connect Reddit": same handshake; tokens go to Secrets Manager and the web app refreshes the 1-hour access token on demand.
  if (requestPath === "/connections/reddit/complete" && event?.requestContext?.http?.method === "POST") {
    return completeRedditConnect(event, parseJsonBody(event), connectDatabase, json);
  }

  // "Connect Snapchat": same handshake; the web app trades the code and reads the Public Profile, tokens go to Secrets Manager.
  if (requestPath === "/connections/snapchat/complete" && event?.requestContext?.http?.method === "POST") {
    return completeSnapchatConnect(event, parseJsonBody(event), connectDatabase, json);
  }

  // "Connect TikTok": same handshake; one TikTok account per brand, refresh-token expiry as the reconnect date.
  if (requestPath === "/connections/tiktok/complete" && event?.requestContext?.http?.method === "POST") {
    return completeTiktokConnect(event, parseJsonBody(event), connectDatabase, json);
  }

  // "Disconnect" on Connections, any network: unlink the brand's account rows and hold its approved posts.
  if (requestPath === "/connections/disconnect" && event?.requestContext?.http?.method === "POST") {
    return disconnectNetwork(event, parseJsonBody(event), connectDatabase, json);
  }

  // "Connect Pinterest": same handshake as TikTok; one Pinterest account per brand, refresh-token expiry as the reconnect date.
  if (requestPath === "/connections/pinterest/complete" && event?.requestContext?.http?.method === "POST") {
    return completePinterestConnect(event, parseJsonBody(event), connectDatabase, json);
  }

  // Tracked links (web /api/l/<code> and /api/link-events, via server-side proxies); same shared key.
  if (requestPath === "/links" && event?.requestContext?.http?.method === "POST") {
    return handleLinks(parseJsonBody(event), connectDatabase, json);
  }

  // Elettro MultiCam (web /multicam host page and /mc/<code> band page, via server-side proxies); same shared key.
  if (requestPath === "/multicam" && event?.requestContext?.http?.method === "POST") {
    return handleMultiCam(parseJsonBody(event), connectDatabase, json);
  }

  // Review page (web /review): list, approve, skip, edit, swap and plan posts; same shared key as the connect routes.
  if (requestPath === "/planner/review" && event?.requestContext?.http?.method === "POST") {
    return handlePlannerReview(event, parseJsonBody(event), connectDatabase, json);
  }

  const routedBody = requestPath === "/assets/bulk-update" ? parseJsonBody(event) : {};
  const dropboxAction = event.action || routedBody.action;
  if(dropboxAction === "move-brand-folder") return moveBrandFolder(routedBody,connectDatabase,json);
  if(dropboxAction === "relink-moved-dropbox-file") return relinkMovedDropboxFile(routedBody,{connectDatabase,json,
    verify:async(brand,path)=>{
      if(!process.env.DROPBOX_SYNC_FUNCTION_NAME)return json(503,{ok:false,error:"Dropbox sync Lambda unavailable"});
      const response=await lambdaInvoker.send(new InvokeCommand({FunctionName:process.env.DROPBOX_SYNC_FUNCTION_NAME,InvocationType:"RequestResponse",
        Payload:Buffer.from(JSON.stringify({action:"verify-brand-upload",brand,path}))}));
      if(response.FunctionError)return json(502,{ok:false,error:"Dropbox verification Lambda failed"});
      return JSON.parse(Buffer.from(response.Payload||[]).toString("utf8"));
    }});
  if (dropboxAction === "complete-dropbox-upload") return completeDropboxUpload(event);
  if (dropboxAction === "register-existing-dropbox-asset") return completeDropboxUpload(event, true);
  if (["create-brand-folder", "prepare-brand-upload"].includes(dropboxAction)) return proxyDropboxWrite(event);
  if (dropboxAction === "dropbox-list-folders") return browseDropboxFolders(event);

  if (requestPath === "/assets/bulk-update" && ["start-dropbox-upload-session", "append-dropbox-upload-session", "finish-dropbox-upload-session"].includes(routedBody?.action)) {
    return handleDropboxUploadSession(routedBody);
  }


  if (
    event?.action === "direct-upload-presign" ||
    (requestPath === "/assets/bulk-update" && routedBody?.action === "direct-upload-presign") ||

    (requestPath === "/assets/upload/presign" && event?.requestContext?.http?.method === "POST")
  ) {
    return presignDirectUploads(event);
  }

  if (
    event?.action === "direct-upload-complete" ||
    (requestPath === "/assets/bulk-update" && routedBody?.action === "direct-upload-complete") ||
    (requestPath === "/assets/upload/complete" && event?.requestContext?.http?.method === "POST")
  ) {
    return completeDirectUploads(event);
  }

  if (event?.action === "configure-planner-account") {
    return configurePlannerAccount(event);
  }

  if (
    event?.action === "run-planner-v1" ||
    (requestPath === "/planner/run" && event?.requestContext?.http?.method === "POST")
  ) {
    return runPlannerV1(event);
  }

  if (
    event?.action === "bulk-update-assets" ||
    (requestPath === "/assets/bulk-update" && event?.requestContext?.http?.method === "POST")
  ) {
    return bulkUpdateAssets(event);
  }

  return existingHandler(event);
};

