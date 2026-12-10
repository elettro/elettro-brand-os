import { connectKeyHeaders } from "@/lib/dev-api-key";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { gatewayBrandConfigs, SHARED_LIBRARY_ID } from "@/lib/brand-config";
import { cleanFileName, extensionOf, nextFreeName, sameContentMatches, sameContentMessage, type SameContentMatch } from "@/lib/ai-mcp-file-move";

/**
 * Elettro AI Gateway V1: shared, provider-neutral actions.
 * This module owns validation and operations. Transport authentication is handled
 * by the Next.js route; a future OAuth/MCP adapter can invoke the SAME actions.
 * Nothing here makes stock source files publishable.
 */
const API_BASE = process.env.BRAND_OS_API_BASE_URL ||
  process.env.NEXT_PUBLIC_BRAND_OS_API_BASE_URL ||
  "https://zkjngy7rdd.execute-api.us-east-1.amazonaws.com";
const STOCK_ROOT = "/1---elettro-brand-os/creative-assets";
const secrets = new SecretsManagerClient({ region: "us-east-1" });
type Dict = Record<string, unknown>;
type Scope = "brand" | "stock";

export class GatewayError extends Error {
  // actualBrandSlug is set only when an existing asset was requested under the
  // wrong brand. Transports decide whether the caller may be told that brand.
  constructor(public status: number, message: string, public actualBrandSlug?: string) {
    super(message); this.name = "GatewayError";
  }
}
function record(value: unknown): Dict {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new GatewayError(400, "Expected an object");
  return value as Dict;
}
function str(value: unknown, label: string, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new GatewayError(400, "Invalid " + label);
  return value.trim();
}
function brandConfig(slug: unknown) {
  const name = str(slug, "brandSlug", 100);
  const config = gatewayBrandConfigs.find(item => item.id === name);
  if (!config) throw new GatewayError(400, "Unknown brand");
  return config;
}
function folderPath(value: unknown, root: string, allowRoot = true): string {
  if (typeof value !== "string" || value.length > 2048) throw new GatewayError(400, "Invalid Dropbox path");
  const path = value.replace(/\\/g, "/").replace(/\/+$/, "");
  const segments = path.split("/");
  if (segments.some((part, index) => index > 0 && (!part || part === "." || part === ".."))) {
    throw new GatewayError(400, "Unsafe Dropbox path");
  }
  const within = path.toLowerCase() === root.toLowerCase() ||
    path.toLowerCase().startsWith(root.toLowerCase() + "/");
  if (!within || (!allowRoot && path.toLowerCase() === root.toLowerCase())) {
    throw new GatewayError(403, "Path outside selected library");
  }
  return path;
}
function rootFor(scope: Scope, brandSlug: unknown): string {
  return scope === "stock" ? STOCK_ROOT : brandConfig(brandSlug).dropboxRoot;
}
function scopeFor(value: unknown): Scope {
  if (value !== "brand" && value !== "stock") throw new GatewayError(400, "scope must be brand or stock");
  return value;
}
function metadataPatch(value: unknown): Dict {
  const input = record(value);
  const permitted = new Set(["title", "topic", "contentGroup", "creativeFamily", "creativeNotes", "tags", "priority"]);
  if (!Object.keys(input).length) throw new GatewayError(400, "Metadata cannot be empty");
  for (const [key, val] of Object.entries(input)) {
    if (!permitted.has(key)) throw new GatewayError(400, "Unsupported metadata field: " + key);
    if (key === "tags") {
      if (!Array.isArray(val) || val.length > 50 ||
        val.some(t => typeof t !== "string" || !t.trim() || t.length > 100) ||
        val.join(", ").length > 500) throw new GatewayError(400, "Invalid tags");
    } else if (key === "priority") {
      if (!["low", "normal", "high"].includes(String(val))) throw new GatewayError(400, "Invalid priority");
    } else if (val !== null && (typeof val !== "string" || val.length > 2000)) {
      throw new GatewayError(400, "Invalid metadata value: " + key);
    }
  }
  return input;
}
function assetId(value: unknown): string {
  const id = str(value, "assetId", 60);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
    throw new GatewayError(400, "Invalid asset ID");
  return id;
}
async function api(path: string, body?: Dict): Promise<Dict> {
  const response = await fetch(API_BASE + path, {
    method: body ? "POST" : "GET",
    headers: await connectKeyHeaders({ "content-type": "application/json" }),
    ...(body ? { body: JSON.stringify(body) } : {}),
    cache: "no-store"
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || result.ok === false)
    throw new GatewayError(response.ok ? 502 : 502, "Elettro registry request failed");
  return record(result);
}
type AssetSummary = {
  id: string; brandSlug: string; filename: string; sourcePath?: string;
  title?: string; topic?: string; contentGroup?: string;
  creativeFamily?: string; creativeNotes?: string; tags?: string[];
  ingestStatus?: string; enrichmentStatus?: string; approvalStatus?: string;
};
function sanitizedAsset(value: unknown): AssetSummary {
  const a = record(value);
  return {
    id: String(a.id || ""), brandSlug: String(a.brandSlug || ""), filename: String(a.filename || ""),
    ...(typeof a.sourcePath === "string" ? { sourcePath: a.sourcePath } : typeof a.sourceUrl === "string" && a.sourceUrl.startsWith("/") ? {sourcePath:a.sourceUrl} : {}),
    ...(typeof a.title === "string" ? { title: a.title } : {}),
    ...(typeof a.topic === "string" ? { topic: a.topic } : {}),
    ...(typeof a.contentGroup === "string" ? { contentGroup: a.contentGroup } : {}),
    ...(typeof a.creativeFamily === "string" ? { creativeFamily: a.creativeFamily } : {}),
    ...(typeof a.creativeNotes === "string" ? { creativeNotes: a.creativeNotes } : {}),
    ...(Array.isArray(a.tags) ? { tags: a.tags.filter(t => typeof t === "string") as string[] } : {}),
    ...(typeof a.ingestStatus === "string" ? { ingestStatus: a.ingestStatus } : {}),
    ...(typeof a.enrichmentStatus === "string" ? {enrichmentStatus:a.enrichmentStatus} : {}),
    ...(typeof a.approvalStatus === "string" ? { approvalStatus: a.approvalStatus } : {})
  };
}
async function ownedAsset(id: string, slug: string): Promise<AssetSummary> {
  const response = await api("/assets?id=" + encodeURIComponent(id));
  const asset = sanitizedAsset(response.asset);
  if (!asset.id) throw new GatewayError(404, "Asset not found in selected brand");
  if (asset.brandSlug !== slug)
    throw new GatewayError(404, "Asset not found in selected brand", asset.brandSlug || undefined);
  return asset;
}

async function dropboxToken(): Promise<string> {
  const secret = await secrets.send(new GetSecretValueCommand({ SecretId: "elettro-brand-os-dev/dropbox" }));
  const cfg = JSON.parse(secret.SecretString || "{}") as Record<string, string>;
  const refresh = cfg.refresh_token || cfg.refreshToken;
  const key = cfg.app_key || cfg.appKey;
  const password = cfg.app_secret || cfg.appSecret;
  if (!refresh || !key || !password) throw new GatewayError(503, "Dropbox connection unavailable");
  const result = await fetch("https://api.dropboxapi.com/oauth2/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: key, client_secret: password }),
    cache: "no-store"
  });
  if (!result.ok) throw new GatewayError(503, "Dropbox authorization failed");
  const token = await result.json() as { access_token?: string };
  if (!token.access_token) throw new GatewayError(503, "Dropbox authorization unavailable");
  return token.access_token;
}
async function dropboxCall<T>(token: string, endpoint: string, body: Dict): Promise<T> {
  const result = await fetch("https://api.dropboxapi.com/2/files/" + endpoint, {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store"
  });
  if (!result.ok) {
    if (result.status === 409) throw new GatewayError(409, "Dropbox path not found or conflicts with an existing item");
    throw new GatewayError(502, "Dropbox operation failed");
  }
  return result.json() as Promise<T>;
}


// Read-only identity checks use the full registry, including retired assets.
type RegistrationRecord = {
  id: string; brandSlug: string; filename: string;
  sourcePath?: string; sourceUrl?: string; sourceFileId?: string; sourceExternalId?: string;
  ingestStatus?: string; approvalStatus?: string;
};
async function registrationCandidates(
  brandSlug: string, dropboxFileId: string
): Promise<{existing?: RegistrationRecord; uncertain: RegistrationRecord[]; inventoryComplete: boolean; uniquenessEnforced: boolean}> {
  // This endpoint queries the entire database by immutable Dropbox ID.
  // The legacy GET /assets endpoint contains only the latest 500 records
  // and MUST NOT be used to authorize asset registration.
  const lookup = await api(
    "/assets?brandSlug=" + encodeURIComponent(brandSlug) +
    "&dropboxFileId=" + encodeURIComponent(dropboxFileId)
  );
  if (lookup.lookupComplete !== true || lookup.lookupVersion !== 2 ||
      lookup.dropboxFileId !== dropboxFileId ||
      lookup.queryBrandSlug !== brandSlug ||
      !Number.isInteger(lookup.matchCount) ||
      !Array.isArray(lookup.matches)) {
    throw new GatewayError(502, "Authoritative Dropbox-ID lookup is not available");
  }
  const count=lookup.matchCount as number;
  const entries=lookup.matches as unknown[];
  if(count<0 || count>1 || count!==entries.length)
    throw new GatewayError(409, "Conflicting registrations for this Dropbox file ID; manual review required");
  const uniquenessEnforced=lookup.uniquenessIndexValid===true && lookup.identityCheckValidated===true;
  if(count===0)return {inventoryComplete:true,uncertain:[],uniquenessEnforced};
  const recordData=record(entries[0]);
  const sourceFileId=recordData.sourceFileId;
  const sourceExternalId=recordData.sourceExternalId;
  if(recordData.sourceType!=="dropbox" ||
      (sourceFileId!==dropboxFileId&&sourceExternalId!==dropboxFileId))
    throw new GatewayError(502,"Registry did not return a matching Dropbox file ID");
  if((typeof sourceFileId==="string"&&sourceFileId!==dropboxFileId) ||
     (typeof sourceExternalId==="string"&&sourceExternalId!==dropboxFileId))
    throw new GatewayError(409,"The asset has conflicting Dropbox IDs; manual review required");
  if(recordData.retiredAt!==null&&recordData.retiredAt!==undefined)
    throw new GatewayError(409,"This Dropbox file is linked to a retired asset; manual review required");
  if(recordData.brandSlug!==brandSlug)
    throw new GatewayError(409,"Dropbox file is already indexed under another brand");
  if(typeof recordData.id!=="string"||
     typeof recordData.filename!=="string")
    throw new GatewayError(502,"Registry returned an invalid asset identity");
  const existing:RegistrationRecord={
    id:recordData.id,brandSlug,filename:recordData.filename,
    ...(typeof sourceFileId==="string"?{sourceFileId}:{}),
    ...(typeof sourceExternalId==="string"?{sourceExternalId}:{}),
    ...(typeof recordData.sourcePath==="string"?{sourcePath:recordData.sourcePath}:{}),
    ...(typeof recordData.sourceUrl==="string"?{sourceUrl:recordData.sourceUrl}:{}),
    ...(typeof recordData.ingestStatus==="string"?{ingestStatus:recordData.ingestStatus}:{}),
    ...(typeof recordData.approvalStatus==="string"?{approvalStatus:recordData.approvalStatus}:{})
  };
  return {existing,uncertain:[],inventoryComplete:true,uniquenessEnforced};
}

export const SCAN_MAX_FILES = 100;
export const SCAN_FILE_PATTERN = /\.(png|jpe?g|webp|gif|mp4|mov|m4v|webm|pdf)$/i;
// Files in one listing that hold exactly the same bytes (Dropbox content hash), by path.
export function sameContentGroups(files: Array<{ path: string; contentHash?: string | null }>): Map<string, string[]> {
  const byHash = new Map<string, string[]>();
  for (const file of files) {
    if (!file.contentHash) continue;
    byHash.set(file.contentHash, [...(byHash.get(file.contentHash) || []), file.path]);
  }
  const out = new Map<string, string[]>();
  for (const paths of byHash.values()) {
    if (paths.length < 2) continue;
    for (const path of paths) out.set(path, paths.filter(other => other !== path));
  }
  return out;
}

// Registered assets with exactly these bytes (any brand), other than this Dropbox file.
// null = the registry could not answer (e.g. a backend without the content-hash lookup): unknown, not "none".
async function registeredSameContent(contentHash: string | undefined | null, dropboxFileId: string): Promise<SameContentMatch[] | null> {
  if (!contentHash || !/^[a-f0-9]{64}$/.test(contentHash)) return null;
  try {
    return sameContentMatches(await api("/assets?contentHash=" + encodeURIComponent(contentHash)), contentHash, dropboxFileId);
  } catch { return null; }
}
const contentCheckLabel = (matches: SameContentMatch[] | null) =>
  matches === null ? "unavailable" : matches.length ? "same_content_registered" : "no_same_content";

export const AI_GATEWAY_ACTIONS = [
  "capabilities", "search_assets", "get_asset", "update_asset_metadata",
  "register_existing_asset", "inspect_brand_registration", "inspect_registered_asset", "inspect_global_dropbox_id", "scan_folder", "move_file", "list_folders", "create_folder", "rename_folder", "move_folder"
] as const;

export async function executeAiGateway(input: unknown): Promise<Dict> {
  const command = record(input);
  const action = str(command.action, "action", 60);

  if (action === "capabilities") return {
    ok: true, version: "v1",
    actions: [...AI_GATEWAY_ACTIONS],
    limitations: ["Session-authenticated only; external MCP/OAuth adapter not connected",
      "Shared stock operations are not enabled",
      "New AI registration is temporarily disabled pending database-enforced ID uniqueness",
      "No AI action can directly publish an asset"]
  };

  if (action === "search_assets") {
    const slug = brandConfig(command.brandSlug).id;
    const q = typeof command.query === "string" ? command.query.trim().toLowerCase() : "";
    if (q.length > 160) throw new GatewayError(400, "Search query too long");
    const limit = command.limit === undefined ? 25 : Number(command.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new GatewayError(400, "limit must be 1–50");
    // Filter on the server (up to 2000 newest of this brand or of the shared library), not the global newest 500.
    const result = await api("/assets?brands=" + encodeURIComponent(slug));
    const rows = result.assets;
    if (!Array.isArray(rows)) throw new GatewayError(502, "Asset list unavailable");
    const matches = rows.map(sanitizedAsset).filter(item => item.brandSlug === slug &&
      (!q || [item.filename, item.title, item.topic, item.contentGroup, item.creativeFamily, item.creativeNotes,
        item.sourcePath, ...(item.tags || [])].some(v => (v || "").toLowerCase().includes(q))));
    return { ok: true, brandSlug: slug, total: matches.length, assets: matches.slice(0, limit) };
  }

  if (action === "get_asset") {
    const slug = brandConfig(command.brandSlug).id;
    return { ok: true, asset: await ownedAsset(assetId(command.assetId), slug) };
  }

  if (action === "update_asset_metadata") {
    const slug = brandConfig(command.brandSlug).id;
    const id = assetId(command.assetId);
    const patch = metadataPatch(command.metadata);
    if (command.confirmed !== true) throw new GatewayError(400, "Explicit confirmation required to update metadata");
    const before = await ownedAsset(id, slug);
    const result = await api("/assets/bulk-update", { assetIds: [id], metadata: patch, markReady: false, preserveWorkflowState: true });
    if (result.updated !== 1) throw new GatewayError(502, "Metadata update was not confirmed by the registry");
    // Fail closed if a deployed Lambda silently ignores preserveWorkflowState.
    const after = await ownedAsset(id, slug);
    if (after.ingestStatus !== before.ingestStatus ||
        after.enrichmentStatus !== before.enrichmentStatus ||
        after.approvalStatus !== before.approvalStatus) {
      throw new GatewayError(409, "Metadata was written but asset workflow status changed; inspect the asset before further edits");
    }
    return { ok: true, updated: 1, assetId: id, brandSlug: slug, changedFields: Object.keys(patch) };
  }

  if(action==="inspect_global_dropbox_id"){
    const config=brandConfig(command.brandSlug);
    const id=assetId(command.assetId);
    const response=await api("/assets?id="+encodeURIComponent(id));
    const asset=record(response.asset);
    if(asset.id!==id)
      throw new GatewayError(404,"Asset was not found in selected brand");
    if(asset.brandSlug!==config.id)
      throw new GatewayError(404,"Asset was not found in selected brand",
        typeof asset.brandSlug==="string"&&asset.brandSlug?asset.brandSlug:undefined);
    if(asset.sourceType!=="dropbox")
      throw new GatewayError(400,"The selected asset is not a Dropbox source");
    const linkedIds=[asset.sourceFileId,asset.sourceExternalId]
      .filter((value):value is string=>typeof value==="string"&&value.startsWith("id:"));
    if(linkedIds.length===0)
      return {ok:true,assetId:id,brandSlug:config.id,globalLookupVerified:false,
        verificationStatus:"source_id_unavailable",lookupVersion:2,matchingRecords:0,
        note:"No Dropbox file ID is stored on this asset. Nothing was modified."};
    if(new Set(linkedIds).size!==1)
      throw new GatewayError(409,"Asset contains conflicting Dropbox IDs; manual review required");
    const dropboxFileId=linkedIds[0];
    // This is a DB-only check. No Dropbox token request or mutation is needed.
    const lookup=await registrationCandidates(config.id,dropboxFileId);
    const matched=lookup.existing;
    const verified=!!matched&&matched.id===id;
    return {ok:true,brandSlug:config.id,assetId:id,
      filename:typeof asset.filename==="string"?asset.filename:"",
      dropboxFileId,globalLookupVerified:verified,
      verificationStatus:verified?"globally_unique_match":"source_id_not_found_in_lookup",
      lookupVersion:2,lookupScope:"all_registered_assets",
      matchingRecords:matched?1:0,
      ingestStatus:typeof asset.ingestStatus==="string"?asset.ingestStatus:null,
      approvalStatus:typeof asset.approvalStatus==="string"?asset.approvalStatus:null,
      note:"Read-only global database lookup by immutable Dropbox ID. No registration or Dropbox operation performed."};
  }

  if(action==="inspect_registered_asset"){
    const config=brandConfig(command.brandSlug);
    const id=assetId(command.assetId);
    const result=await api("/assets?id="+encodeURIComponent(id));
    const asset=record(result.asset);
    if(asset.id!==id)
      throw new GatewayError(404,"Asset was not found in selected brand");
    if(asset.brandSlug!==config.id)
      throw new GatewayError(404,"Asset was not found in selected brand",
        typeof asset.brandSlug==="string"&&asset.brandSlug?asset.brandSlug:undefined);
    if(asset.sourceType!=="dropbox")
      throw new GatewayError(400,"The selected asset is not a Dropbox source");
    // Older Dropbox-sync records use sourcePath/sourceFileId; direct dashboard
    // uploads use sourceUrl/sourceExternalId. Both are first-class identities.
    const storedPath=typeof asset.sourcePath==="string"?asset.sourcePath:
      typeof asset.sourceUrl==="string"&&asset.sourceUrl.startsWith("/")?asset.sourceUrl:null;
    const storedFileId=typeof asset.sourceFileId==="string"?asset.sourceFileId:
      typeof asset.sourceExternalId==="string"&&asset.sourceExternalId.startsWith("id:")?asset.sourceExternalId:null;
    const filename=typeof asset.filename==="string"?asset.filename:"";
    const currentState={
      assetId:id,brandSlug:config.id,filename,
      ingestStatus:typeof asset.ingestStatus==="string"?asset.ingestStatus:null,
      approvalStatus:typeof asset.approvalStatus==="string"?asset.approvalStatus:null
    };
    if(!storedPath&&!storedFileId)
      return {ok:true,...currentState,registrationVerified:false,
        verificationStatus:"source_locator_unavailable",
        note:"Neither sync nor direct-upload Dropbox source identifiers are available. No changes were made."};
    if(storedPath)folderPath(storedPath,config.dropboxRoot,false);
    const token=await dropboxToken();
    let file:{".tag"?:string;id?:string;path_display?:string};
    try{
      file=await dropboxCall<{".tag"?:string;id?:string;path_display?:string}>(token,"get_metadata",{path:storedFileId||storedPath});
    }catch(error){
      if(error instanceof GatewayError&&error.status===409)
        return {ok:true,...currentState,registrationVerified:false,
          verificationStatus:"dropbox_file_not_found",note:"Dropbox could not locate this asset. No changes were made."};
      throw error;
    }
    const actualPath=file.path_display||"";
    const within=actualPath.toLowerCase().startsWith(config.dropboxRoot.toLowerCase()+"/");
    const idMatches=!storedFileId||storedFileId===file.id;
    const pathMatches=!storedPath||storedPath.toLowerCase()===actualPath.toLowerCase();
    // Dropbox ID is stable across moves/renames; a stale path must not turn a
    // matching ID into a false mismatch. Still enforce the current brand root.
    const verified=file[".tag"]==="file"&&!!file.id&&within&&idMatches&&(storedFileId?true:pathMatches);
    const pathNeedsSync=verified&&!!storedFileId&&!pathMatches;
    return {ok:true,...currentState,registrationVerified:verified,
      verificationStatus:verified?(pathNeedsSync?"registered_file_moved":"registered_in_dropbox"):"source_mismatch",
      dropboxFileId:file.id||null,
      dropboxPath:actualPath||null,
      pathNeedsSync,
      note:pathNeedsSync?"Stable Dropbox ID verified; its current path differs from the stored path. File was not moved by this check.":
       verified?"Existing asset and Dropbox source verified, without re-registering or changing status.":
       "Registry/Dropbox source mismatch. Do not register again until reviewed."};
  }

  if (action === "inspect_brand_registration" || action === "register_existing_asset") {
    const config=brandConfig(command.brandSlug);
    const path=folderPath(command.path,config.dropboxRoot,false);
    if(!/\.(png|jpe?g|webp|gif|mp4|mov|m4v|webm|pdf)$/i.test(path))
      throw new GatewayError(400,"Only image, video or PDF files are supported");
    if (action === "register_existing_asset") {
      if (config.id === SHARED_LIBRARY_ID)
        throw new GatewayError(403,"Registration requires a brand Dropbox path");
      if (command.confirmed !== true)
        throw new GatewayError(400,"Explicit confirmation required to register an asset");
      const metadata=command.metadata===undefined?{}:metadataPatch(command.metadata);
      // Same bytes already registered (another name, folder or brand)? Stop unless the user said the copy is intended.
      let contentCheck="skipped_by_request";
      if(command.allowSameContent!==true){
        const token=await dropboxToken();
        const file=await dropboxCall<{".tag"?:string;id?:string;content_hash?:string}>(token,"get_metadata",{path});
        if(file[".tag"]!=="file"||!file.id)throw new GatewayError(400,"Selected Dropbox path is not a file");
        const same=await registeredSameContent(file.content_hash,file.id);
        if(same&&same.length)throw new GatewayError(409,sameContentMessage(same));
        contentCheck=contentCheckLabel(same);
      }
      const response=await fetch(API_BASE+"/assets/bulk-update",{
        method:"POST",headers:await connectKeyHeaders({"content-type":"application/json"}),
        body:JSON.stringify({action:"register-existing-dropbox-asset",brandSlug:config.id,path,metadata,confirmed:true}),
        cache:"no-store",signal:AbortSignal.timeout(30000)
      });
      const result=await response.json().catch(()=>null);
      if (response.status===409) throw new GatewayError(409,"Dropbox asset identity conflict. Review the existing registration.");
      if (response.status===503) throw new GatewayError(503,"Dropbox registration is unavailable. Check backend and identity migration readiness.");
      if (!response.ok || result?.ok!==true || (result.created!==0 && result.created!==1))
        throw new GatewayError(502,"Elettro registry did not confirm Dropbox registration");
      const asset=sanitizedAsset(result.asset);
      const id=assetId(asset.id);
      const created=result.created===1;
      return {ok:true,alreadyRegistered:!created,assetId:id,dropboxFileId:result.dropboxFileId,
        brandSlug:config.id,path:result.path,ingestStatus:asset.ingestStatus,
        enrichmentStatus:asset.enrichmentStatus,approvalStatus:asset.approvalStatus,
        metadataUpdated:created && Object.keys(metadata).length>0,contentCheck};
    }
    const token=await dropboxToken();
    const file=await dropboxCall<{".tag"?:string;id?:string;path_display?:string;content_hash?:string}>(token,"get_metadata",{path});
    if(file[".tag"]!=="file"||!file.id)
      throw new GatewayError(400,"Selected Dropbox path is not a file");
    const resolved=file.path_display||path;
    const registry=await registrationCandidates(config.id,file.id);
    const existing=registry.existing;
    const same=existing?[]:await registeredSameContent(file.content_hash,file.id);
    const safeToRegister=!existing && registry.uniquenessEnforced && !(same&&same.length);
    return {ok:true,brandSlug:config.id,path:resolved,dropboxFileId:file.id,
      registrationStatus:existing?"registered":"not_found",
      contentCheck:existing?"not_needed":contentCheckLabel(same),
      sameContentRegistered:same||[],
      asset:existing?{
        id:existing.id,filename:existing.filename,
        ingestStatus:existing.ingestStatus,approvalStatus:existing.approvalStatus
      }:null,
      uncertainMatches:registry.uncertain.map(a=>({id:a.id,filename:a.filename})),
      safeToRegister,
      inventoryComplete:registry.inventoryComplete,
      note:existing?"Immutable Dropbox ID matched an existing brand asset. No registration performed.":
        same&&same.length?sameContentMessage(same):
        safeToRegister?"No registration matched this Dropbox ID. The database uniqueness guard is active.":
          "No registration matched this Dropbox ID. Creation requires the database identity migration."};
  }

  if(action==="rename_folder"||action==="move_folder"){
    const config=brandConfig(command.brandSlug);
    if(command.confirmed!==true)throw new GatewayError(400,"Explicit confirmation required to move or rename a folder");
    const path=folderPath(command.path,config.dropboxRoot,false);
    const fields:Dict=action==="rename_folder"?{name:str(command.name,"folder name",180)}:
      {parentPath:folderPath(command.parentPath,config.dropboxRoot)};
    if(typeof fields.name==="string"&&(/[\/\\\x00-\x1f]/.test(fields.name)||fields.name==="."||fields.name===".."))
      throw new GatewayError(400,"Unsafe folder name");
    const response=await fetch(API_BASE+"/assets/bulk-update",{method:"POST",headers:await connectKeyHeaders({"content-type":"application/json"}),
      body:JSON.stringify({action:"move-brand-folder",operation:action==="rename_folder"?"rename":"move",brandSlug:config.id,path,...fields,confirmed:true}),
      cache:"no-store",signal:AbortSignal.timeout(60000)});
    const result=await response.json().catch(()=>null);
    if(!result||typeof result!=="object")throw new GatewayError(502,"Folder operation response unavailable; inspect folder before retrying");
    if(!response.ok)throw new GatewayError(response.status===409?409:502,typeof result.error==="string"?result.error:"Folder operation failed");
    return {...result,brandSlug:config.id};
  }

  if (action === "scan_folder") {
    // Read-only inventory of the FILES in one brand folder, each with its registry status.
    // Identity comes from Dropbox and the database-wide ID lookup, never from the caller.
    const config = brandConfig(command.brandSlug);
    const path = folderPath(command.path || config.dropboxRoot, config.dropboxRoot);
    const recursive = command.recursive === true;
    const limit = command.limit === undefined ? SCAN_MAX_FILES : Number(command.limit);
    const offset = command.offset === undefined ? 0 : Number(command.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > SCAN_MAX_FILES) throw new GatewayError(400, "limit must be 1–" + SCAN_MAX_FILES);
    if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new GatewayError(400, "Invalid offset");
    const token = await dropboxToken();
    type Entry = { ".tag": string; id?: string; name?: string; path_display?: string; size?: number; server_modified?: string; content_hash?: string };
    const found: Entry[] = [];
    let unsupported = 0, cursor: string | undefined, pages = 0;
    do {
      if (++pages > 50) throw new GatewayError(502, "Dropbox folder listing exceeded safety limit");
      const page = await dropboxCall<{ entries: Entry[]; has_more: boolean; cursor: string }>(
        token, cursor ? "list_folder/continue" : "list_folder",
        cursor ? { cursor } : { path, recursive, include_deleted: false, limit: 500 }
      );
      for (const item of page.entries) {
        if (item[".tag"] !== "file" || !item.id || !item.path_display ||
          !item.path_display.toLowerCase().startsWith(config.dropboxRoot.toLowerCase() + "/")) continue;
        if (SCAN_FILE_PATTERN.test(item.path_display)) found.push(item); else unsupported += 1;
      }
      cursor = page.has_more ? page.cursor : undefined;
    } while (cursor);
    found.sort((a, b) => String(a.path_display).localeCompare(String(b.path_display)));
    const copies = sameContentGroups(found.map(f => ({ path: String(f.path_display), contentHash: f.content_hash })));
    const selected = found.slice(offset, offset + limit);
    const files: Dict[] = [];
    for (let start = 0; start < selected.length; start += 4) {
      files.push(...await Promise.all(selected.slice(start, start + 4).map(async (file): Promise<Dict> => {
        const base: Dict = {
          name: file.name, path: file.path_display, dropboxFileId: file.id,
          size: file.size ?? null, modified: file.server_modified ?? null, contentHash: file.content_hash ?? null,
          sameContentAs: copies.get(String(file.path_display)) || []
        };
        try {
          const registry = await registrationCandidates(config.id, String(file.id));
          const existing = registry.existing;
          const same = existing ? [] : await registeredSameContent(file.content_hash, String(file.id));
          return { ...base, registrationStatus: existing ? "registered" : same && same.length ? "same_content_registered" : "not_found",
            assetId: existing?.id ?? null, ingestStatus: existing?.ingestStatus ?? null,
            approvalStatus: existing?.approvalStatus ?? null,
            contentCheck: existing ? "not_needed" : contentCheckLabel(same),
            sameContentRegistered: same || [],
            safeToRegister: !existing && registry.uniquenessEnforced && !(same && same.length) };
        } catch (error) {
          if (error instanceof GatewayError && error.status === 409)
            return { ...base, registrationStatus: "conflict", assetId: null, safeToRegister: false, note: error.message };
          throw error;
        }
      })));
    }
    const count = (status: string) => files.filter(f => f.registrationStatus === status).length;
    return { ok: true, brandSlug: config.id, path, recursive, totalFiles: found.length, offset, returned: files.length,
      inventoryComplete: offset + files.length >= found.length,
      registered: count("registered"), notRegistered: count("not_found"), conflicts: count("conflict"),
      sameContentRegistered: count("same_content_registered"),
      unsupportedFilesSkipped: unsupported, files,
      note: "Read-only. sameContentAs lists other files in this listing with identical content; sameContentRegistered lists registered assets anywhere with identical content (a true duplicate, do not register). Nothing was registered or changed." };
  }

  if (action === "move_file") {
    // Move (and optionally rename) ONE file inside one brand. Never overwrites: a taken name gets the
    // next free _vNN. The Dropbox file ID stays the same, and a registered asset is pointed at the new path.
    const config = brandConfig(command.brandSlug);
    if (config.id === SHARED_LIBRARY_ID) throw new GatewayError(403, "File moves are only for brand folders");
    if (command.confirmed !== true) throw new GatewayError(400, "Explicit confirmation required to move a file");
    const source = folderPath(command.path, config.dropboxRoot, false);
    const parent = folderPath(command.parentPath, config.dropboxRoot);
    const token = await dropboxToken();
    type Meta = { ".tag"?: string; id?: string; name?: string; path_display?: string; content_hash?: string };
    const file = await dropboxCall<Meta>(token, "get_metadata", { path: source });
    if (file[".tag"] !== "file" || !file.id || !file.name || !file.path_display)
      throw new GatewayError(400, "Source must be an existing file");
    if (!file.path_display.toLowerCase().startsWith(config.dropboxRoot.toLowerCase() + "/"))
      throw new GatewayError(403, "Source is outside the selected brand");
    const folder = await dropboxCall<Meta>(token, "get_metadata", { path: parent });
    if (folder[".tag"] !== "folder" || !folder.path_display)
      throw new GatewayError(400, "Destination must be an existing folder in the brand (create it first)");
    const requested = command.newName === undefined ? cleanFileName(file.name) : str(command.newName, "file name", 180);
    if (/[\/\\\x00-\x1f]/.test(requested) || requested === "." || requested === "..")
      throw new GatewayError(400, "Unsafe file name");
    if (extensionOf(requested) !== extensionOf(file.name))
      throw new GatewayError(400, "The new name must keep the file extension " + extensionOf(file.name));
    const sourceFolder = file.path_display.slice(0, file.path_display.lastIndexOf("/"));
    const taken: Meta[] = [];
    let cursor: string | undefined, pages = 0;
    do {
      if (++pages > 20) throw new GatewayError(502, "Destination folder listing exceeded safety limit");
      const page = await dropboxCall<{ entries: Meta[]; has_more: boolean; cursor: string }>(
        token, cursor ? "list_folder/continue" : "list_folder",
        cursor ? { cursor } : { path: folder.path_display, recursive: false, include_deleted: false, limit: 500 });
      taken.push(...page.entries.filter(e => e.id !== file.id));
      cursor = page.has_more ? page.cursor : undefined;
    } while (cursor);
    const identical = taken.find(e => e[".tag"] === "file" && e.content_hash && e.content_hash === file.content_hash);
    if (identical) throw new GatewayError(409, "An identical file (same bytes) is already in that folder: " +
      (identical.path_display || identical.name) + ". Nothing was moved.");
    const choice = nextFreeName(requested, taken.map(e => String(e.name || "")));
    const target = folder.path_display + "/" + choice.name;
    if (target === file.path_display)
      return { ok: true, moved: false, brandSlug: config.id, dropboxFileId: file.id, path: target, note: "The file is already there under this name." };
    const registry = await registrationCandidates(config.id, file.id);
    let moved: { metadata?: Meta };
    try {
      moved = await dropboxCall<{ metadata?: Meta }>(token, "move_v2", {
        from_path: file.id, to_path: target, autorename: false, allow_shared_folder: false, allow_ownership_transfer: false });
    } catch (error) {
      if (error instanceof GatewayError && error.status === 409)
        throw new GatewayError(409, "Dropbox refused the move (the name may have just been taken). Nothing was moved.");
      throw new GatewayError(502, "Dropbox move result unknown. Check " + source + " and " + target + " before retrying.");
    }
    if (moved.metadata?.id !== file.id || !moved.metadata.path_display)
      throw new GatewayError(502, "Dropbox did not confirm the moved file. Check " + target + " before retrying.");
    const newPath = moved.metadata.path_display;
    let asset: Dict | null = null;
    if (registry.existing) {
      try {
        const response = await fetch(API_BASE + "/assets/bulk-update", {
          method: "POST", headers: await connectKeyHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ action: "relink-moved-dropbox-file", brandSlug: config.id, path: newPath, confirmed: true }),
          cache: "no-store", signal: AbortSignal.timeout(30000) });
        const result = await response.json().catch(() => null) as Dict | null;
        asset = response.ok && result?.ok === true && result.assetId === registry.existing.id
          ? { assetId: registry.existing.id, pathUpdated: true }
          : { assetId: registry.existing.id, pathUpdated: false,
              note: "The file moved, but the asset still shows the old path until the next Dropbox sync. Do not move it again." };
      } catch {
        asset = { assetId: registry.existing.id, pathUpdated: false,
          note: "The file moved, but the asset path update did not answer. The next Dropbox sync fixes the path. Do not move it again." };
      }
    }
    return { ok: true, moved: true, brandSlug: config.id, dropboxFileId: file.id,
      previousPath: file.path_display, path: newPath, renamed: choice.renamed || choice.name !== file.name,
      nameChangedToAvoidOverwrite: choice.renamed,
      registered: !!registry.existing, asset,
      note: (sourceFolder.toLowerCase() === folder.path_display.toLowerCase() ? "Renamed" : "Moved") +
        " in Dropbox; the Dropbox file ID is unchanged. Approval, tags and metadata are unchanged. Nothing was published." };
  }

  if (action === "list_folders" || action === "create_folder") {
    const scope = scopeFor(command.scope);
    const root = rootFor(scope, command.brandSlug);
    const path = folderPath(command.path || root, root);
    const token = await dropboxToken();
    if (action === "list_folders") {
      const folders: Array<{ id: string; name: string; path: string }> = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        if (++pages > 50) throw new GatewayError(502, "Dropbox folder listing exceeded safety limit");
        const page = await dropboxCall<{ entries: Array<{ ".tag": string; id: string; name: string; path_display: string }>; has_more: boolean; cursor: string }>(
          token, cursor ? "list_folder/continue" : "list_folder",
          cursor ? { cursor } : { path, recursive: false, include_deleted: false, limit: 200 }
        );
        for (const item of page.entries) {
          if (item[".tag"] === "folder" && item.path_display &&
            item.path_display.toLowerCase().startsWith(root.toLowerCase() + "/"))
            folders.push({ id: item.id, name: item.name, path: item.path_display });
        }
        cursor = page.has_more ? page.cursor : undefined;
      } while (cursor);
      return { ok: true, scope, path, folders };
    }
    const name = str(command.name, "folder name", 180);
    if (/[\/\\\x00-\x1f]/.test(name) || name === "." || name === "..")
      throw new GatewayError(400, "Unsafe folder name");
    if (command.confirmed !== true) throw new GatewayError(400, "Explicit confirmation required to create folder");
    const created = await dropboxCall<{ metadata: { id: string; path_display: string } }>(
      token, "create_folder_v2", { path: path + "/" + name, autorename: false }
    );
    return { ok: true, scope, path: created.metadata.path_display, dropboxFolderId: created.metadata.id };
  }

  throw new GatewayError(400, "Unsupported AI Gateway action");
}

