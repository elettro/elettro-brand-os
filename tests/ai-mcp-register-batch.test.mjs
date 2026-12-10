import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {batchRegisterExistingAssets,mergeIntoExisting,reviewLabel,REGISTER_BATCH_BUDGET_MS} from "../apps/web/lib/ai-mcp-register-batch.ts";
import {MCP_TOOLS,toolsForClient,findAuthorizedTool} from "../apps/web/lib/ai-mcp-tools.ts";

const fail=(status,message)=>Object.assign(new Error(message),{status});
const ROOT="/1---elettro-brand-os/brands/stashbox/band/video/9x16/music-video/";

// A stand-in for the gateway: a registry keyed by path, with the same answers the real actions give.
function fakeGateway(seed={}){
 const assets=new Map(Object.entries(seed));
 const calls=[];
 let next=1;
 const run=async command=>{
  calls.push(command);
  if(command.action==="register_existing_asset"){
   if(command.confirmed!==true)throw fail(400,"Explicit confirmation required to register an asset");
   if(!command.path.startsWith(ROOT))throw fail(403,"Path outside selected library");
   if(command.path.includes("other-brand"))throw fail(409,"Dropbox asset identity conflict. Review the existing registration.");
   if(command.path.includes("boom"))throw new Error("socket hang up");
   const existing=assets.get(command.path);
   if(existing)return {ok:true,alreadyRegistered:true,assetId:existing.id,dropboxFileId:existing.dropboxFileId,path:command.path,approvalStatus:existing.approvalStatus};
   const created={id:"00000000-0000-4000-8000-"+String(next).padStart(12,"0"),dropboxFileId:"id:FILE"+String(next++).padStart(6,"0"),approvalStatus:"needs_review",...command.metadata};
   assets.set(command.path,created);
   return {ok:true,alreadyRegistered:false,assetId:created.id,dropboxFileId:created.dropboxFileId,path:command.path,approvalStatus:"needs_review"};
  }
  const asset=[...assets.values()].find(a=>a.id===command.assetId);
  if(command.action==="get_asset")return {ok:true,asset};
  if(command.action==="update_asset_metadata"){Object.assign(asset,command.metadata);return {ok:true,updated:1};}
  if(command.action==="inspect_global_dropbox_id")
   return {ok:true,globalLookupVerified:!asset.unverifiable,dropboxFileId:asset.dropboxFileId};
  throw fail(400,"Unsupported AI Gateway action");
 };
 return {run,calls,assets};
}
const item=(name,metadata={title:name,tags:["stashbox","music-video"]})=>({path:ROOT+name+".mp4",metadata});

test("a batch of 17 new files registers each once, verified, waiting in Needs Final Review",async()=>{
 const gateway=fakeGateway();
 const items=Array.from({length:17},(_,i)=>item("song-"+i));
 const result=await batchRegisterExistingAssets({brandSlug:"stashbox",items,confirmed:true},{run:gateway.run,fail});
 assert.equal(result.ok,true);
 assert.deepEqual([result.requested,result.registered,result.alreadyRegistered,result.verified,result.failed,result.notAttempted],[17,17,0,17,0,0]);
 assert.equal(new Set(result.outcomes.map(o=>o.assetId)).size,17);
 assert.equal(new Set(result.outcomes.map(o=>o.dropboxFileId)).size,17);
 assert.ok(result.outcomes.every(o=>o.outcome==="registered"&&o.verified===true&&o.reviewLabel==="Needs Final Review"));
 assert.deepEqual(result.outcomes.map(o=>o.path),items.map(i=>i.path));
 assert.match(result.note,/Nothing was uploaded, moved, scheduled or published/);
});

test("repeating the same batch creates nothing new and returns the same asset IDs",async()=>{
 const gateway=fakeGateway();
 const request={brandSlug:"stashbox",items:[item("a"),item("b"),item("c")],confirmed:true};
 const first=await batchRegisterExistingAssets(request,{run:gateway.run,fail});
 const second=await batchRegisterExistingAssets(request,{run:gateway.run,fail});
 assert.equal(second.ok,true);
 assert.deepEqual([second.registered,second.alreadyRegistered,second.verified],[0,3,3]);
 assert.deepEqual(second.outcomes.map(o=>o.assetId),first.outcomes.map(o=>o.assetId));
 assert.equal(gateway.assets.size,3);
});

test("an already registered asset keeps its metadata and only gains new tags and empty fields",async()=>{
 const path=ROOT+"on-the-ropes.mp4";
 const gateway=fakeGateway({[path]:{id:"7be4fc79-c674-48b7-85b2-d66076131ec2",dropboxFileId:"id:EXISTING01",approvalStatus:"approved",
  title:"On the Ropes",topic:"On the Ropes",creativeNotes:"",tags:["song:on-the-ropes","stashbox"]}});
 const result=await batchRegisterExistingAssets({brandSlug:"stashbox",confirmed:true,items:[{path,metadata:{
  title:"A different title",creativeNotes:"Promote Stashbox Radio.",tags:["Stashbox","cta:stream-radio"]}}]},{run:gateway.run,fail});
 const outcome=result.outcomes[0];
 assert.equal(outcome.outcome,"already_registered");
 assert.equal(outcome.reviewLabel,"Approved");
 assert.deepEqual(outcome.metadataSaved.sort(),["creativeNotes","tags"]);
 const asset=gateway.assets.get(path);
 assert.equal(asset.title,"On the Ropes");
 assert.equal(asset.creativeNotes,"Promote Stashbox Radio.");
 assert.deepEqual(asset.tags,["song:on-the-ropes","stashbox","cta:stream-radio"]);
 assert.equal(asset.approvalStatus,"approved");
});

test("merging never exceeds the registry's tag limits and never replaces text",()=>{
 const many=Array.from({length:49},(_,i)=>"t"+i);
 assert.deepEqual(mergeIntoExisting({tags:many},{tags:["x","y","z"]}).tags.length,50);
 const long=Array.from({length:32},(_,i)=>"tag-number-"+i);
 const merged=mergeIntoExisting({tags:long},{tags:["another-long-tag-that-does-not-fit","b"]}).tags||long;
 assert.ok(merged.join(", ").length<=500);
 assert.deepEqual(mergeIntoExisting({title:"Keep",tags:["a"]},{title:"Replace",tags:["A"]}),{});
 assert.equal(reviewLabel("needs_review"),"Needs Final Review");
});

test("one bad file does not stop the others, and each failure says why",async()=>{
 const gateway=fakeGateway();
 const result=await batchRegisterExistingAssets({brandSlug:"stashbox",confirmed:true,items:[
  item("good"),{path:"/1---elettro-brand-os/brands/elettro/secret.mp4",metadata:{}},item("other-brand"),item("boom")
 ]},{run:gateway.run,fail});
 assert.equal(result.ok,false);
 assert.deepEqual(result.outcomes.map(o=>o.outcome),["registered","invalid_path","conflict","failed"]);
 assert.deepEqual([result.registered,result.invalid,result.conflicts,result.failed,result.verified],[1,1,1,1,1]);
 assert.equal(result.outcomes[1].error,"Path outside selected library");
 assert.equal(result.outcomes[3].error,"Registration failed"); // internal error text is not passed on
 assert.equal(gateway.assets.size,1);
});

test("a registration the read-back cannot confirm is reported as unverified, not as success",async()=>{
 const path=ROOT+"ghost.mp4";
 const gateway=fakeGateway({[path]:{id:"11111111-1111-4111-8111-111111111111",dropboxFileId:"id:GHOST00001",approvalStatus:"needs_review",unverifiable:true}});
 const result=await batchRegisterExistingAssets({brandSlug:"stashbox",confirmed:true,items:[{path,metadata:{}}]},{run:gateway.run,fail});
 assert.equal(result.ok,false);
 assert.equal(result.verified,0);
 assert.equal(result.outcomes[0].verified,false);
 assert.match(result.outcomes[0].error,/read-back check did not confirm/);
});

test("when time runs out the rest is reported as not attempted and nothing is half done",async()=>{
 const gateway=fakeGateway();
 let clock=0;
 const result=await batchRegisterExistingAssets({brandSlug:"stashbox",confirmed:true,
  items:Array.from({length:9},(_,i)=>item("slow-"+i))},
  {run:async c=>{if(c.action==="register_existing_asset")clock+=REGISTER_BATCH_BUDGET_MS/4;return gateway.run(c);},fail,now:()=>clock});
 assert.equal(result.ok,false);
 assert.equal(result.registered,6);
 assert.equal(result.notAttempted,3);
 assert.deepEqual(result.outcomes.slice(6).map(o=>o.outcome),["not_attempted","not_attempted","not_attempted"]);
 assert.equal(gateway.assets.size,6);
 assert.match(result.note,/Send only those again/);
});

test("the batch refuses unconfirmed, empty, oversized and repeated requests before touching anything",async()=>{
 const gateway=fakeGateway();
 const deps={run:gateway.run,fail};
 await assert.rejects(batchRegisterExistingAssets({brandSlug:"stashbox",items:[item("a")]},deps),/confirmation/);
 await assert.rejects(batchRegisterExistingAssets({brandSlug:"stashbox",items:[],confirmed:true},deps),/1–25/);
 await assert.rejects(batchRegisterExistingAssets({brandSlug:"stashbox",confirmed:true,items:Array.from({length:26},(_,i)=>item("n"+i))},deps),/1–25/);
 await assert.rejects(batchRegisterExistingAssets({brandSlug:"stashbox",confirmed:true,items:[item("a"),{path:(ROOT+"A.MP4"),metadata:{}}]},deps),/listed twice/);
 await assert.rejects(batchRegisterExistingAssets({brandSlug:"stashbox",confirmed:true,items:[{metadata:{}}]},deps),/full Dropbox path/);
 assert.equal(gateway.calls.length,0);
});

test("scan is read-only for readers; batch registration needs the register permission and confirmation",()=>{
 const reader={clientId:"chatgpt_private",brandSlugs:["stashbox"],permissions:["assets:read","folders:read"]};
 const writer={...reader,permissions:["assets:read","folders:read","assets:write","folders:write","assets:upload"]};
 const owner={...reader,permissions:[...writer.permissions,"assets:register"]};
 const scan=toolsForClient(reader).find(t=>t.name==="elettro_scan_brand_folder");
 assert.deepEqual(scan.annotations,{readOnlyHint:true,destructiveHint:false,idempotentHint:true});
 assert.equal(findAuthorizedTool("elettro_register_brand_files",reader),undefined);
 assert.equal(findAuthorizedTool("elettro_register_brand_files",writer),undefined);
 const batch=toolsForClient(owner).find(t=>t.name==="elettro_register_brand_files");
 assert.deepEqual(batch.annotations,{readOnlyHint:false,destructiveHint:false,idempotentHint:true});
 assert.deepEqual(batch.inputSchema.required,["brandSlug","items","confirmed"]);
 assert.equal(batch.inputSchema.properties.items.maxItems,25);
 assert.equal(batch.inputSchema.properties.confirmed.const,true);
 assert.ok(!batch.inputSchema.properties.brandSlug.enum.includes("creative-assets"));
 assert.equal(MCP_TOOLS.find(t=>t.name==="elettro_scan_brand_folder").action,"scan_folder");
});

test("the route sends both tools through the brand check, and the scan never leaves the brand root",()=>{
 const route=readFileSync(new URL("../apps/web/app/api/mcp/route.ts",import.meta.url),"utf8");
 const gateway=readFileSync(new URL("../apps/web/lib/ai-gateway.ts",import.meta.url),"utf8");
 assert.ok(route.indexOf("requireMcpScope(identity,tool.permission,args.brandSlug)")<route.indexOf('tool.action==="batch_register_existing_assets"'));
 assert.match(route,/"list_folders","scan_folder"/); // listed as read-only, so it is not written to the mutation audit log
 const scan=gateway.split('if (action === "scan_folder") {')[1].split('if (action === "move_file"')[0];
 assert.match(scan,/folderPath\(command\.path \|\| config\.dropboxRoot, config\.dropboxRoot\)/);
 assert.match(scan,/startsWith\(config\.dropboxRoot\.toLowerCase\(\) \+ "\/"\)/);
 assert.match(scan,/registrationCandidates\(config\.id, String\(file\.id\)\)/);
 assert.ok(!/bulk-update|create_folder|upload|move/.test(scan));
});

test("files registered on purpose are approved and planner-ready at once (Dean 2026-12-10), not left in review", async () => {
 const { readFileSync } = await import("node:fs");
 const src = readFileSync(new URL("../services/dev-api-lambda/index.mjs", import.meta.url), "utf8");
 const insert = src.slice(src.indexOf("if (registerExisting) {"), src.indexOf("} else {", src.indexOf("if (registerExisting) {")));
 assert.match(insert, /'ready','reviewed','approved'/);
 assert.match(insert, /"firstApprovedAt"/);
 assert.doesNotMatch(insert, /needs_review/);
});
