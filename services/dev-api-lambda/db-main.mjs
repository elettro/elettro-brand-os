import { readFileSync } from "node:fs";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import pg from "pg";
import { withDropboxIdentityTransaction, findDropboxAsset, getDropboxIdentityGuard, DropboxIdentityConflict, dropboxCredentials } from "./dropbox-identity.mjs";
import { brandFilter, includeShared, SHARED_LIBRARY_SLUG } from "./api-gate.mjs";

const { Client } = pg;
const secrets = new SecretsManagerClient({});

const DROPBOX_ROOT = "/1---elettro-brand-os";
const DROPBOX_SECRET_DEFAULT = "elettro-brand-os-dev/dropbox";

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
  ["elettro", "/1---elettro-brand-os/brands/elettro"]
];

function assetKindFromName(name = "") {
  const lower = name.toLowerCase();
  if (/\.(mp4|mov|m4v|avi|webm|mkv)$/i.test(lower)) return "video";
  if (/\.(jpg|jpeg|png|webp|gif|tif|tiff|heic|avif)$/i.test(lower)) return "image";
  if (/\.pdf$/i.test(lower)) return "document";
  return null;
}

async function getJsonSecret(secretId) {
  const response = await secrets.send(
    new GetSecretValueCommand({ SecretId: secretId })
  );
  if (!response.SecretString) {
    throw new Error(`Secret ${secretId} has no SecretString value`);
  }
  return JSON.parse(response.SecretString);
}

async function getDropboxAccessToken(rawConfig) {
  const config = dropboxCredentials(rawConfig);
  // Prefer the refresh flow: a stored short-lived access token goes stale.
  const canRefresh = config.appKey && config.appSecret && config.refreshToken;
  if (config.accessToken && !canRefresh) return config.accessToken;

  if (!canRefresh) {
    throw new Error(
      "Dropbox secret must include accessToken or appKey/appSecret/refreshToken"
    );
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: config.refreshToken,
    client_id: config.appKey,
    client_secret: config.appSecret
  });

  const response = await fetch("https://api.dropboxapi.com/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Dropbox token refresh failed: ${response.status} ${text}`);
  }

  const token = await response.json();
  return token.access_token;
}

async function dropboxApi(path, token, body) {
  const response = await fetch(`https://api.dropboxapi.com/2/${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json"
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Dropbox API ${path} failed: ${response.status} ${text}`);
  }

  return response.json();
}

function brandSlugForDropboxPath(pathLower = "") {
  const normalized = pathLower.toLowerCase();
  const match = [...DROPBOX_BRAND_ROOTS]
    .sort((a, b) => b[1].length - a[1].length)
    .find(([, root]) => normalized === root || normalized.startsWith(`${root}/`));
  return match?.[0] ?? null;
}


function json(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  };
}

export const handler = async (event = {}) => {
  const secretId = process.env.DB_SECRET_NAME;
  const hostOverride = process.env.DB_HOST;

  if (!secretId) {
    return json(500, { ok: false, error: "DB_SECRET_NAME is not configured" });
  }

  let client;

  try {
    console.log("[health] starting Secrets Manager lookup");
    const response = await secrets.send(
      new GetSecretValueCommand({ SecretId: secretId })
    );
    console.log("[health] Secrets Manager lookup succeeded");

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

    console.log("[health] preparing PostgreSQL client");
    client = new Client({
      host,
      port,
      database,
      user,
      password,
      ssl: {
        rejectUnauthorized: false
      },
      connectionTimeoutMillis: 5000,
      query_timeout: 5000
    });

    console.log("[health] starting PostgreSQL connect");
    await client.connect();
    console.log("[health] PostgreSQL connect succeeded");

    const requestPath =
      event?.rawPath ||
      event?.requestContext?.http?.path ||
      event?.path ||
      "";

    const requestAction =
      event?.action ||
      (requestPath === "/brands" ? "brands" : null) ||
      (requestPath === "/dashboard" ? "dashboard" : null) ||
      (requestPath === "/assets" ? "assets" : null) ||
      (requestPath === "/content-pool" ? "content-pool" : null) ||
      (requestPath === "/dropbox/register" ? "register-dropbox" : null) ||
      (requestPath === "/dropbox/sync" ? "dropbox-sync" : null);


    if (requestAction === "register-dropbox") {
      const organization = await client.query(
        'SELECT "id" FROM "Organization" WHERE "slug" = $1 LIMIT 1',
        ["elettro"]
      );
      if (!organization.rows[0]) {
        throw new Error("Elettro organization not found");
      }

      const organizationId = organization.rows[0].id;
      const secretRef = process.env.DROPBOX_SECRET_NAME || DROPBOX_SECRET_DEFAULT;

      let connection = await client.query(
        'SELECT "id" FROM "StorageConnection" WHERE "organizationId" = $1 AND "provider" = $2 LIMIT 1',
        [organizationId, "dropbox"]
      );

      let storageConnectionId = connection.rows[0]?.id;
      if (!storageConnectionId) {
        const created = await client.query(
          `INSERT INTO "StorageConnection"
            ("organizationId","provider","accountRef","secretRef","status","updatedAt")
           VALUES ($1,'dropbox','pending',$2,'pending',CURRENT_TIMESTAMP)
           RETURNING "id"`,
          [organizationId, secretRef]
        );
        storageConnectionId = created.rows[0].id;
      }

      for (const [slug, rootPath] of DROPBOX_BRAND_ROOTS) {
        const brand = await client.query(
          'SELECT "id" FROM "Brand" WHERE "organizationId" = $1 AND "slug" = $2 LIMIT 1',
          [organizationId, slug]
        );
        if (!brand.rows[0]) continue;

        // Update the existing brand root in place to preserve its ID and Asset.storageRootId references.
        const existingRoot = await client.query(
          'SELECT "id" FROM "BrandStorageRoot" WHERE "brandId" = $1 AND "storageConnectionId" = $2 LIMIT 1',
          [brand.rows[0].id, storageConnectionId]
        );
        if (existingRoot.rows[0]) {
          await client.query(
            `UPDATE "BrandStorageRoot" SET "rootPath" = $2, "rootPathLower" = $3,
                    "status" = 'active', "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`,
            [existingRoot.rows[0].id, rootPath, rootPath.toLowerCase()]
          );
        } else {
          await client.query(
            `INSERT INTO "BrandStorageRoot"
              ("brandId","storageConnectionId","rootPath","rootPathLower","status","updatedAt")
             VALUES ($1,$2,$3,$4,'active',CURRENT_TIMESTAMP)
             ON CONFLICT ("storageConnectionId","rootPathLower")
             DO UPDATE SET "brandId" = EXCLUDED."brandId", "status" = 'active', "updatedAt" = CURRENT_TIMESTAMP`,
            [brand.rows[0].id, storageConnectionId, rootPath, rootPath.toLowerCase()]
          );
        }
      }

      return json(200, {
        ok: true,
        message: "Dropbox connection shell and six brand roots registered",
        storageConnectionId,
        status: "pending"
      });
    }

    if (requestAction === "dropbox-sync") {
      const dropboxSecretId =
        process.env.DROPBOX_SECRET_NAME || DROPBOX_SECRET_DEFAULT;
      console.log("[dropbox] reading Dropbox secret");
      const dropboxConfig = await getJsonSecret(dropboxSecretId);
      const accessToken = await getDropboxAccessToken(dropboxConfig);
      console.log("[dropbox] credentials ready");

      const organization = await client.query(
        'SELECT "id" FROM "Organization" WHERE "slug" = $1 LIMIT 1',
        ["elettro"]
      );
      if (!organization.rows[0]) {
        throw new Error("Elettro organization not found");
      }
      const organizationId = organization.rows[0].id;

      let connection = await client.query(
        'SELECT "id","syncCursor" FROM "StorageConnection" WHERE "organizationId" = $1 AND "provider" = $2 LIMIT 1',
        [organizationId, "dropbox"]
      );

      if (!connection.rows[0]) {
        throw new Error("Dropbox connection is not registered. Run register-dropbox first.");
      }

      const storageConnectionId = connection.rows[0].id;
      const cursor = event?.cursor || connection.rows[0].syncCursor || null;

      const listing = cursor
        ? await dropboxApi("files/list_folder/continue", accessToken, { cursor })
        : await dropboxApi("files/list_folder", accessToken, {
            path: DROPBOX_ROOT,
            recursive: true,
            include_deleted: false,
            include_non_downloadable_files: false,
            limit: 500
          });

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
        rootRows.rows.map((row) => [row.brandId, row])
      );

      let indexed = 0;
      let skipped = 0;

      for (const entry of listing.entries || []) {
        if (entry[".tag"] !== "file") continue;
        const kind = assetKindFromName(entry.name);
        if (!kind) {
          skipped += 1;
          continue;
        }

        const pathLower = (entry.path_lower || "").toLowerCase();
        const brandSlug = brandSlugForDropboxPath(pathLower);
        const brandId = brandIdBySlug.get(brandSlug);
        if (!brandId) {
          skipped += 1;
          continue;
        }

        const root = rootByBrandId.get(brandId);
        await withDropboxIdentityTransaction(client,entry.id,brandId,async(identified)=>{
        const existing={rows:identified?[{id:identified.id}]:[]};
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
                 "updatedAt" = CURRENT_TIMESTAMP
             WHERE "id" = $1`,
            [
              existing.rows[0].id,
              root?.id ?? null,
              entry.path_display || entry.path_lower,
              pathLower,
              entry.content_hash || null,
              entry.name,
              String(entry.size || 0),
              kind,
              JSON.stringify({
                rev: entry.rev || null,
                serverModified: entry.server_modified || null,
                clientModified: entry.client_modified || null
              })
            ]
          );
        } else {
          const insertedAsset=await client.query(
            `INSERT INTO "Asset"
              ("brandId","storageRootId","sourceType","sourceFileId","sourceMetadata",
               "sourcePath","sourcePathLower","contentHash","filename","fileSizeBytes",
               "kind","ingestStatus","enrichmentStatus","approvalStatus","updatedAt")
             VALUES
              ($1,$2,'dropbox',$3,$4::jsonb,$5,$6,$7,$8,$9,$10::"AssetKind",
               'raw','pending','approved',CURRENT_TIMESTAMP) ON CONFLICT DO NOTHING RETURNING "id"`,
            [
              brandId,
              root?.id ?? null,
              entry.id,
              JSON.stringify({
                rev: entry.rev || null,
                serverModified: entry.server_modified || null,
                clientModified: entry.client_modified || null
              }),
              entry.path_display || entry.path_lower,
              pathLower,
              entry.content_hash || null,
              entry.name,
              String(entry.size || 0),
              kind
            ]
          );
          if(!insertedAsset.rows[0]) {
            const concurrent=await findDropboxAsset(client,entry.id,brandId);
            if(!concurrent)throw new DropboxIdentityConflict("Dropbox sync insert collided with an unrelated constraint");
          }
        }

        });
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
          dropboxConfig.accountId || "dropbox",
          listing.cursor || null
        ]
      );

      return json(200, {
        ok: true,
        message: "Dropbox sync page completed",
        indexed,
        skipped,
        hasMore: Boolean(listing.has_more),
        cursor: listing.cursor || null
      });
    }

    if (requestAction === "brands") {
      const only = brandFilter(event);
      const result = await client.query(
        'SELECT "id", "name", "slug", "timezone", "status" FROM "Brand" WHERE ($1::text[] IS NULL OR "slug" = ANY($1::text[])) ORDER BY "name"',
        [only]
      );
      return json(200, { ok: true, brands: result.rows });
    }

    if (requestAction === "dashboard") {
      // With ?brands=a,b every count covers only those brands (never all-brands totals).
      const only = brandFilter(event);
      const result = await client.query(`
        SELECT
          (SELECT COUNT(*)::int FROM "Brand" WHERE "status" = 'active' AND ($1::text[] IS NULL OR "slug" = ANY($1::text[]))) AS "brands",
          (SELECT COUNT(*)::int FROM "StorageConnection" WHERE "status" = 'active' AND $1::text[] IS NULL) AS "dropboxAccounts",
          (SELECT COUNT(*)::int FROM "Asset" a JOIN "Brand" b ON b."id" = a."brandId"
            WHERE $1::text[] IS NULL OR b."slug" = ANY($1::text[])) AS "assetsIndexed",
          (
            SELECT COUNT(*)::int
            FROM "Asset" a JOIN "Brand" b ON b."id" = a."brandId"
            WHERE a."approvalStatus" = 'approved'
              AND a."ingestStatus" = 'ready'
              AND a."retiredAt" IS NULL
              AND ($1::text[] IS NULL OR b."slug" = ANY($1::text[]))
          ) AS "approvedInPool"
      `, [only]);
      return json(200, { ok: true, dashboard: result.rows[0] });
    }

    if (requestAction === "audit-dropbox-ids") {
      // Direct Lambda test only. Aggregate read-only audit over the full Asset
      // table, including retired records and BOTH Dropbox identifier columns.
      const totals = await client.query(`
        SELECT
          COUNT(*)::int AS "dropboxAssets",
          COUNT(*) FILTER (
            WHERE "sourceFileId" IS NULL AND "sourceExternalId" IS NULL
          )::int AS "missingSourceIds",
          COUNT(*) FILTER (
            WHERE "sourceFileId" IS NOT NULL AND "sourceExternalId" IS NOT NULL
              AND "sourceFileId" <> "sourceExternalId"
          )::int AS "conflictingSourceIds",
          COUNT(*) FILTER (
            WHERE ("sourceFileId" IS NOT NULL AND
                   "sourceFileId" !~ '^id:[A-Za-z0-9_-]{8,200}$')
               OR ("sourceExternalId" IS NOT NULL AND
                   "sourceExternalId" !~ '^id:[A-Za-z0-9_-]{8,200}$')
          )::int AS "invalidSourceIdRows"
        FROM "Asset"
        WHERE "sourceType" = 'dropbox'
      `);
      const duplicates = await client.query(`
        WITH keys AS (
          SELECT a."id", k."dropboxId"
          FROM "Asset" a
          CROSS JOIN LATERAL (
            SELECT DISTINCT "dropboxId"
            FROM unnest(ARRAY[a."sourceFileId", a."sourceExternalId"])
              AS identity("dropboxId")
            WHERE "dropboxId" IS NOT NULL AND "dropboxId" <> ''
          ) AS k
          WHERE a."sourceType" = 'dropbox'
        ), collisions AS (
          SELECT "dropboxId"
          FROM keys
          GROUP BY "dropboxId"
          HAVING COUNT(DISTINCT "id") > 1
        )
        SELECT COUNT(*)::int AS "duplicateDropboxIds" FROM collisions
      `);
      const integrity = await getDropboxIdentityGuard(client);
      return json(200, {
        ok: true, readOnly: true, auditVersion: 2,
        ...totals.rows[0], ...duplicates.rows[0], ...integrity,
        note: "This audit does not create indexes or modify database records."
      });
    }

    if (requestAction === "assets") {
      const assetId = event?.queryStringParameters?.id || null;
      const metadataOptions = event?.queryStringParameters?.metadataOptions === "1";
      const brandSlug = event?.queryStringParameters?.brandSlug || null;

      if (metadataOptions) {
        if (!brandSlug) {
          return json(400, { ok: false, error: "brandSlug is required for metadata options" });
        }

        const result = await client.query(`
          SELECT
            ARRAY_REMOVE(ARRAY_AGG(DISTINCT a."topic" ORDER BY a."topic"), NULL) AS "topics",
            ARRAY_REMOVE(ARRAY_AGG(DISTINCT a."contentGroup" ORDER BY a."contentGroup"), NULL) AS "contentGroups",
            ARRAY_REMOVE(ARRAY_AGG(DISTINCT a."creativeFamily" ORDER BY a."creativeFamily"), NULL) AS "creativeFamilies"
          FROM "Asset" a
          JOIN "Brand" b ON b."id" = a."brandId"
          WHERE b."slug" = $1
            AND a."retiredAt" IS NULL
        `, [brandSlug]);

        const row = result.rows[0] || {};
        return json(200, {
          ok: true,
          topics: (row.topics || []).filter(Boolean),
          contentGroups: (row.contentGroups || []).filter(Boolean),
          creativeFamilies: (row.creativeFamilies || []).filter(Boolean)
        });
      }

      const contentHash = event?.queryStringParameters?.contentHash || null;
      if (contentHash) {
        // Same-bytes lookup over ALL Dropbox assets (any brand, retired included): the Dropbox
        // content hash from a sync row ("contentHash") or a direct registration (sourceMetadata).
        if (assetId || metadataOptions || typeof contentHash !== "string" || !/^[a-f0-9]{64}$/.test(contentHash)) {
          return json(400, { ok: false, error: "Valid 64-character Dropbox content hash required" });
        }
        const lookup = await client.query(`
          SELECT a."id", a."filename", a."sourceFileId", a."sourceExternalId",
                 COALESCE(a."sourcePath", a."sourceUrl") AS "sourcePath", a."retiredAt",
                 a."approvalStatus", b."slug" AS "brandSlug",
                 COUNT(*) OVER()::int AS "matchCount"
          FROM "Asset" a
          JOIN "Brand" b ON b."id" = a."brandId"
          WHERE a."sourceType" = 'dropbox'
            AND (a."contentHash" = $1 OR a."sourceMetadata"->>'contentHash' = $1)
          ORDER BY a."retiredAt" NULLS FIRST, a."createdAt" DESC, a."id"
          LIMIT 10
        `, [contentHash]);
        return json(200, {
          ok: true, lookupComplete: true, lookupVersion: 1, contentHash,
          matchCount: lookup.rows[0]?.matchCount || 0,
          matches: lookup.rows.map(({ matchCount: _count, ...asset }) => asset)
        });
      }

      const dropboxFileId = event?.queryStringParameters?.dropboxFileId || null;
      if (dropboxFileId) {
        // Authoritative registry lookup over ALL assets and BOTH Dropbox ID columns.
        // Do not rely on the most-recent-500 asset list for duplicate protection.
        if (assetId || metadataOptions ||
            typeof dropboxFileId !== "string" ||
            !/^id:[A-Za-z0-9_-]{8,200}$/.test(dropboxFileId) ||
            !DROPBOX_BRAND_ROOTS.some(([slug]) => slug === brandSlug)) {
          return json(400, { ok: false, error: "Valid brandSlug and Dropbox file ID required" });
        }
        const lookup = await client.query(`
          SELECT
            a."id", a."filename", a."sourceType",
            a."sourceFileId", a."sourceExternalId",
            a."sourcePath", a."sourceUrl", a."retiredAt",
            a."ingestStatus", a."approvalStatus",
            b."slug" AS "brandSlug",
            COUNT(*) OVER()::int AS "matchCount"
          FROM "Asset" a
          JOIN "Brand" b ON b."id" = a."brandId"
          WHERE a."sourceType" = 'dropbox'
            AND (a."sourceFileId" = $1 OR a."sourceExternalId" = $1)
          ORDER BY a."retiredAt" NULLS FIRST, a."createdAt" DESC, a."id"
          LIMIT 3
        `, [dropboxFileId]);
        const matchCount = lookup.rows[0]?.matchCount || 0;
        return json(200, {
          ok: true, lookupComplete: true, lookupVersion: 2,
          dropboxFileId, queryBrandSlug: brandSlug,
          matchCount,
          ...(await getDropboxIdentityGuard(client)),
          matches: lookup.rows.map(({ matchCount: _count, ...asset }) => asset)
        });
      }

      if (assetId) {
        const result = await client.query(`
          SELECT
            a."id",
            a."filename",
            a."kind",
            a."sourceType",
            a."sourceFileId",
            a."sourceExternalId",
            a."sourcePath",
            a."sourceUrl",
            a."fileSizeBytes",
            a."ingestStatus",
            a."enrichmentStatus",
            a."approvalStatus",
            a."title",
            a."aiDescription",
            a."contentGroup",
            a."topic",
            a."creativeFamily",
            a."creativeNotes",
            a."tags",
            a."commerceLinks",
            a."aspectRatioLabel",
            a."folderSuggestions",
            a."eligibilityType",
            a."eligibleFrom",
            a."eligibleUntil",
            a."annualFromMmdd",
            a."annualUntilMmdd",
            a."containsSpecificPricing",
            a."priority",
            a."allowedDestinations",
            a."excludedDestinations",
            a."width",
            a."height",
            a."durationMs",
            a."hasAudio",
            a."createdAt",
            a."updatedAt",
            (SELECT MAX(pl."publishedAt") FROM "PublicationLedger" pl WHERE pl."assetId" = a."id") AS "lastUsedAt",
            to_jsonb(a)->'allowedBrandSlugs' AS "allowedBrandSlugs",
            b."slug" AS "brandSlug",
            b."name" AS "brandName"
          FROM "Asset" a
          JOIN "Brand" b ON b."id" = a."brandId"
          WHERE a."id" = $1::uuid
            AND ($2::text[] IS NULL OR b."slug" = ANY($2::text[])
               OR ($3::boolean AND b."slug" = $4 AND (COALESCE(cardinality(a."allowedBrandSlugs"),0) = 0 OR a."allowedBrandSlugs" && $2::text[])))
          LIMIT 1
        `, [assetId, brandFilter(event), includeShared(event), SHARED_LIBRARY_SLUG]);

        if (!result.rows[0]) return json(404, { ok: false, error: "Asset not found" });
        return json(200, { ok: true, asset: result.rows[0] });
      }

      const result = await client.query(`
        SELECT
          a."id",
          a."filename",
          a."kind",
          a."sourceType",
          a."sourcePath",
          a."fileSizeBytes",
          a."ingestStatus",
          a."enrichmentStatus",
          a."approvalStatus",
          a."contentGroup",
          a."topic",
          a."tags",
          a."commerceLinks",
          a."aspectRatioLabel",
          a."folderSuggestions",
          a."eligibilityType",
          a."priority",
          a."createdAt",
          (SELECT MAX(pl."publishedAt") FROM "PublicationLedger" pl WHERE pl."assetId" = a."id") AS "lastUsedAt",
          to_jsonb(a)->'allowedBrandSlugs' AS "allowedBrandSlugs",
          b."slug" AS "brandSlug",
          b."name" AS "brandName"
        FROM "Asset" a
        JOIN "Brand" b ON b."id" = a."brandId"
        WHERE ($1::text[] IS NULL OR b."slug" = ANY($1::text[])
               OR ($2::boolean AND b."slug" = $3 AND (COALESCE(cardinality(a."allowedBrandSlugs"),0) = 0 OR a."allowedBrandSlugs" && $1::text[])))
        ORDER BY a."createdAt" DESC
        LIMIT 2000
      `, [brandFilter(event), includeShared(event), SHARED_LIBRARY_SLUG]);
      return json(200, { ok: true, assets: result.rows });
    }

    if (requestAction === "content-pool") {
      const result = await client.query(`
        SELECT
          a."id",
          a."filename",
          a."kind",
          a."sourcePath",
          a."aspectRatioLabel",
          a."folderSuggestions",
          a."createdAt",
          (SELECT MAX(pl."publishedAt") FROM "PublicationLedger" pl WHERE pl."assetId" = a."id") AS "lastUsedAt",
          a."contentGroup",
          a."topic",
          a."tags",
          a."commerceLinks",
          a."eligibilityType",
          a."priority",
          b."slug" AS "brandSlug",
          b."name" AS "brandName"
        FROM "Asset" a
        JOIN "Brand" b ON b."id" = a."brandId"
        WHERE a."approvalStatus" = 'approved'
          AND a."ingestStatus" = 'ready'
          AND a."retiredAt" IS NULL
          AND (
            ($2::boolean AND b."slug" = $3
              AND ($1::text[] IS NULL OR $3 = ANY($1::text[]) OR COALESCE(cardinality(a."allowedBrandSlugs"),0) = 0 OR a."allowedBrandSlugs" && $1::text[]))
            OR (NOT $2::boolean AND ($1::text[] IS NULL OR b."slug" = ANY($1::text[])))
          )
        ORDER BY a."updatedAt" DESC
        LIMIT 2000
      `, [brandFilter(event), event?.queryStringParameters?.stock === "1", SHARED_LIBRARY_SLUG]);
      return json(200, { ok: true, assets: result.rows });
    }

    if (event?.action === "init-db") {
      console.log("[init] starting schema initialization");
      const initSql = readFileSync(new URL("./init.sql", import.meta.url), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(initSql);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }

      const brandCount = await client.query(
        'SELECT COUNT(*)::int AS count FROM "Brand"'
      );
      console.log("[init] schema initialization succeeded");

      return json(200, {
        ok: true,
        message: "DEV database initialized",
        database,
        brands: brandCount.rows[0]?.count ?? 0
      });
    }

    const result = await client.query("SELECT 1 AS ok");
    console.log("[health] SELECT 1 succeeded");

    return json(200, {
      ok: true,
      message: "Authenticated PostgreSQL connection succeeded",
      database,
      result: result.rows[0]
    });
  } catch (error) {
    if(error instanceof DropboxIdentityConflict) {
      console.error("[dropbox-identity] rejected", error.message);
      return json(409,{ok:false,error:error.message});
    }
    console.error("[health] failed:", error instanceof Error ? error.message : error);
    return json(500, {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown database connection error"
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
};
