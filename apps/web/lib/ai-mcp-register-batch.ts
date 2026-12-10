/**
 * Batch registration of files that are ALREADY in a brand's Dropbox folder.
 * Each file goes through the existing single-file gateway action, so the
 * server-resolved Dropbox ID, the per-ID lock and the database uniqueness
 * index stay the only authority on identity. Nothing is uploaded, moved,
 * approved, scheduled or published here.
 *
 * Kept free of "@/" value imports so the plain Node tests can load it; the
 * route passes the gateway executor and its error class in.
 */
type Dict=Record<string,unknown>;
export type RegisterBatchDeps={
 run:(command:Dict)=>Promise<Dict>;
 fail:(status:number,message:string)=>Error;
 now?:()=>number;
};
export type RegisterOutcome={
 path:string;
 outcome:"registered"|"already_registered"|"conflict"|"invalid_path"|"failed"|"not_attempted";
 assetId?:string;dropboxFileId?:string;
 approvalStatus?:string;reviewLabel?:string;
 metadataSaved?:string[];verified?:boolean;error?:string;
};
export const REGISTER_BATCH_MAX=25;
// The web host cuts long requests off; stop starting new files well before that
// and report the rest as not_attempted so the caller can send them again.
export const REGISTER_BATCH_BUDGET_MS=20000;
const CONCURRENCY=3;
const TEXT_FIELDS=["title","topic","contentGroup","creativeFamily","creativeNotes"] as const;

function isRecord(value:unknown):value is Dict{
 return !!value&&typeof value==="object"&&!Array.isArray(value);
}
function statusOf(error:unknown):number{
 return isRecord(error)&&typeof error.status==="number"?error.status:500;
}
export function reviewLabel(approvalStatus:unknown):string|undefined{
 return approvalStatus==="needs_review"?"Needs Final Review":
  approvalStatus==="approved"?"Approved":undefined;
}
/**
 * What to write onto an asset that was already registered: add the requested
 * tags to the ones it has, and fill only fields that are still empty. Existing
 * titles, notes and tags are never replaced.
 */
export function mergeIntoExisting(existing:Dict,requested:Dict):Dict{
 const patch:Dict={};
 for(const field of TEXT_FIELDS){
  const want=requested[field];
  const have=existing[field];
  if(typeof want==="string"&&want.trim()&&!(typeof have==="string"&&have.trim()))patch[field]=want;
 }
 if(Array.isArray(requested.tags)){
  const have=Array.isArray(existing.tags)?existing.tags.filter((t):t is string=>typeof t==="string"):[];
  const seen=new Set(have.map(t=>t.toLowerCase()));
  const merged=[...have];
  for(const tag of requested.tags){
   if(typeof tag!=="string"||!tag.trim()||seen.has(tag.trim().toLowerCase()))continue;
   const next=[...merged,tag.trim()];
   // The registry allows 50 tags and 500 characters in total; stop adding before either limit.
   if(next.length>50||next.join(", ").length>500)break;
   merged.push(tag.trim());seen.add(tag.trim().toLowerCase());
  }
  if(merged.length>have.length)patch.tags=merged;
 }
 return patch;
}

async function registerOne(brandSlug:string,item:{path:string;metadata:Dict;allowSameContent?:boolean},deps:RegisterBatchDeps):Promise<RegisterOutcome>{
 try{
  const result=await deps.run({action:"register_existing_asset",brandSlug,path:item.path,metadata:item.metadata,confirmed:true,
   ...(item.allowSameContent===true?{allowSameContent:true}:{})});
  const assetId=String(result.assetId||"");
  const outcome:RegisterOutcome={
   path:typeof result.path==="string"?result.path:item.path,
   outcome:result.alreadyRegistered===true?"already_registered":"registered",
   assetId,
   ...(typeof result.dropboxFileId==="string"?{dropboxFileId:result.dropboxFileId}:{}),
   ...(typeof result.approvalStatus==="string"?{approvalStatus:result.approvalStatus,reviewLabel:reviewLabel(result.approvalStatus)}:{}),
   metadataSaved:result.alreadyRegistered===true?[]:Object.keys(item.metadata)
  };
  if(result.alreadyRegistered===true&&Object.keys(item.metadata).length){
   // The registry returns an existing asset untouched. Add what was asked for without replacing what is there.
   const current=await deps.run({action:"get_asset",brandSlug,assetId});
   const patch=mergeIntoExisting(isRecord(current.asset)?current.asset:{},item.metadata);
   if(Object.keys(patch).length){
    await deps.run({action:"update_asset_metadata",brandSlug,assetId,metadata:patch,confirmed:true});
    outcome.metadataSaved=Object.keys(patch);
   }
  }
  // Independent read-back by immutable Dropbox ID across every registered asset.
  try{
   const check=await deps.run({action:"inspect_global_dropbox_id",brandSlug,assetId});
   outcome.verified=check.globalLookupVerified===true&&
    (!outcome.dropboxFileId||check.dropboxFileId===outcome.dropboxFileId);
  }catch{outcome.verified=false;}
  if(!outcome.verified)outcome.error="Registered, but the read-back check did not confirm it. Check this file again before relying on it.";
  return outcome;
 }catch(error){
  const status=statusOf(error);
  const message=error instanceof Error&&status!==500?error.message:"Registration failed";
  return {path:item.path,
   outcome:status===409?"conflict":status===400||status===403?"invalid_path":"failed",
   error:message};
 }
}

export async function batchRegisterExistingAssets(input:unknown,deps:RegisterBatchDeps){
 if(!isRecord(input))throw deps.fail(400,"Expected a batch request");
 if(input.confirmed!==true)
  throw deps.fail(400,"Explicit confirmation required before registering files");
 if(typeof input.brandSlug!=="string"||!input.brandSlug)throw deps.fail(400,"Brand required");
 if(!Array.isArray(input.items)||input.items.length<1||input.items.length>REGISTER_BATCH_MAX)
  throw deps.fail(400,"Provide 1–"+REGISTER_BATCH_MAX+" files per registration batch");
 const items:Array<{path:string;metadata:Dict;allowSameContent?:boolean}>=[];
 const seen=new Set<string>();
 for(const value of input.items){
  if(!isRecord(value)||typeof value.path!=="string"||!value.path.trim()||value.path.length>2048)
   throw deps.fail(400,"Each file needs its full Dropbox path");
  const path=value.path.trim();
  if(seen.has(path.toLowerCase()))throw deps.fail(400,"The same file is listed twice in this batch");
  seen.add(path.toLowerCase());
  if(value.metadata!==undefined&&!isRecord(value.metadata))
   throw deps.fail(400,"Invalid metadata for "+path);
  items.push({path,metadata:isRecord(value.metadata)?value.metadata:{},...(value.allowSameContent===true?{allowSameContent:true}:{})});
 }
 const now=deps.now||Date.now;
 const startedAt=now();
 const outcomes:RegisterOutcome[]=[];
 for(let start=0;start<items.length;start+=CONCURRENCY){
  const group=items.slice(start,start+CONCURRENCY);
  if(now()-startedAt>=REGISTER_BATCH_BUDGET_MS){
   outcomes.push(...items.slice(start).map((item):RegisterOutcome=>({path:item.path,outcome:"not_attempted"})));
   break;
  }
  outcomes.push(...await Promise.all(group.map(item=>registerOne(input.brandSlug as string,item,deps))));
 }
 const count=(name:RegisterOutcome["outcome"])=>outcomes.filter(o=>o.outcome===name).length;
 const done=outcomes.filter(o=>o.outcome==="registered"||o.outcome==="already_registered");
 const verified=done.filter(o=>o.verified===true).length;
 const notAttempted=count("not_attempted");
 return {
  ok:verified===items.length,brandSlug:input.brandSlug,requested:items.length,
  registered:count("registered"),alreadyRegistered:count("already_registered"),
  verified,conflicts:count("conflict"),invalid:count("invalid_path"),failed:count("failed"),notAttempted,
  outcomes,
  note:(notAttempted?"Time ran out before "+notAttempted+" file(s) were started. Send only those again; finished files are safe to repeat. ":"")+
   "New files are approved and can be planned; already registered files keep their own approval. Nothing was uploaded, moved, scheduled or published."
 };
}
