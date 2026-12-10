// After a registered Dropbox file was moved or renamed (by the MCP file-move tool or by hand),
// point its asset at the new path. Dropbox is the authority: the caller sends only the new path,
// the Dropbox worker resolves its immutable file ID, and the asset with that ID gets the new path.
// Workflow state (approval, ingest, metadata) is never touched. Idempotent.

const BRAND_ROOT = "/1---elettro-brand-os/brands/";

function relinkPath(value, metadata) {
  const data = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? { ...metadata } : {};
  for (const key of ["path", "path_display"]) if (typeof data[key] === "string") data[key] = value;
  if (typeof data.path_lower === "string") data.path_lower = value.toLowerCase();
  return data;
}

/**
 * @param {object} body {brandSlug, path, confirmed:true}
 * @param {{verify:(brandSlug:string,path:string)=>Promise<{statusCode:number,body:string}>, connectDatabase:()=>Promise<any>, json:(s:number,b:object)=>any}} deps
 */
export async function relinkMovedDropboxFile(body, { verify, connectDatabase, json }) {
  let client;
  try {
    const brandSlug = String(body?.brandSlug || "").trim().toLowerCase();
    if (!/^[a-z0-9-]{2,40}$/.test(brandSlug) || brandSlug === "creative-assets")
      return json(400, { ok: false, error: "Valid brand required" });
    if (body?.confirmed !== true) return json(400, { ok: false, error: "Explicit confirmation required" });
    const root = BRAND_ROOT + brandSlug;
    const path = String(body?.path || "").replace(/\\/g, "/");
    if (!path.toLowerCase().startsWith(root.toLowerCase() + "/") ||
        path.slice(1).split("/").some(part => !part || part === "." || part === ".." || part.includes("\0")))
      return json(400, { ok: false, error: "File path must be inside the brand folder" });

    const verification = await verify(brandSlug, path);
    if (verification?.statusCode !== 200) return verification;
    const file = JSON.parse(verification.body || "{}");
    if (typeof file.id !== "string" || !file.id.startsWith("id:") || typeof file.path !== "string" ||
        file.path.toLowerCase() !== path.toLowerCase())
      return json(409, { ok: false, error: "Dropbox resolved a different file" });

    client = await connectDatabase();
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const found = await client.query(`
      SELECT a."id", a."sourcePath", a."sourcePathLower", a."sourceUrl", a."sourceMetadata", a."retiredAt", b."slug" AS "brandSlug"
      FROM "Asset" a JOIN "Brand" b ON b."id" = a."brandId"
      WHERE a."sourceType" = 'dropbox' AND (a."sourceFileId" = $1 OR a."sourceExternalId" = $1)
      FOR UPDATE OF a`, [file.id]);
    if (found.rows.length === 0) {
      await client.query("ROLLBACK");
      return json(200, { ok: true, registered: false, dropboxFileId: file.id, path: file.path,
        note: "This Dropbox file is not registered; nothing to update." });
    }
    if (found.rows.length > 1) throw Object.assign(new Error("More than one asset holds this Dropbox ID; manual review required"), { status: 409 });
    const asset = found.rows[0];
    if (asset.brandSlug !== brandSlug) throw Object.assign(new Error("This Dropbox file is registered under another brand"), { status: 409 });
    if (asset.retiredAt) throw Object.assign(new Error("This Dropbox file belongs to a retired asset; manual review required"), { status: 409 });
    const previousPath = typeof asset.sourcePath === "string" ? asset.sourcePath :
      typeof asset.sourceUrl === "string" && asset.sourceUrl.startsWith("/") ? asset.sourceUrl : null;
    if (previousPath === file.path) {
      await client.query("ROLLBACK");
      return json(200, { ok: true, registered: true, updated: false, assetId: asset.id, dropboxFileId: file.id, path: file.path,
        note: "The asset already points to this path." });
    }
    const sourceMetadata = relinkPath(file.path, asset.sourceMetadata);
    await client.query(`
      UPDATE "Asset" SET
        "sourcePath" = CASE WHEN "sourcePath" IS NULL THEN NULL ELSE $2 END,
        "sourcePathLower" = CASE WHEN "sourcePath" IS NULL THEN "sourcePathLower" ELSE lower($2) END,
        "sourceUrl" = CASE WHEN "sourceUrl" IS NOT NULL AND left("sourceUrl",1) = '/' THEN $2 ELSE "sourceUrl" END,
        "filename" = $3,
        "sourceMetadata" = $4::jsonb,
        "updatedAt" = CURRENT_TIMESTAMP
      WHERE "id" = $1`, [asset.id, file.path, String(file.name || file.path.split("/").pop()), JSON.stringify(sourceMetadata)]);
    await client.query("COMMIT");
    return json(200, { ok: true, registered: true, updated: true, assetId: asset.id, dropboxFileId: file.id,
      previousPath, path: file.path, note: "Asset path updated; approval, tags and other metadata unchanged." });
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("[relink-moved-dropbox-file] failed", error instanceof Error ? error.message : error);
    return json(error?.status === 409 ? 409 : 500, { ok: false, error: error instanceof Error ? error.message : "Relink failed" });
  } finally {
    if (client) await client.end().catch(() => {});
  }
}
