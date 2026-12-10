import test from "node:test";
import assert from "node:assert/strict";
import {cleanFileName,extensionOf,nextFreeName,sameContentMatches,sameContentMessage} from "../apps/web/lib/ai-mcp-file-move.ts";
import {relinkMovedDropboxFile} from "../services/dev-api-lambda/dropbox-file-relink.mjs";

test("a desktop copy mark is dropped, the extension kept",()=>{
 assert.equal(cleanFileName("stashbox_on-the-ropes_full-song_9x16_v01 (1).mp4"),"stashbox_on-the-ropes_full-song_9x16_v01.mp4");
 assert.equal(cleanFileName("palm-trees_v01.mp4"),"palm-trees_v01.mp4");
 assert.equal(cleanFileName("live (2024).mp4"),"live (2024).mp4"); // a year in brackets is part of the name, not a copy mark
 assert.equal(extensionOf("A.MP4"),".mp4");
});

test("a taken name gets the next free version, never an overwrite",()=>{
 const name="stashbox_mr-top-mi-up_full-song_9x16_v01.mp4";
 assert.deepEqual(nextFreeName(name,["other.mp4"]),{name,renamed:false});
 assert.deepEqual(nextFreeName(name,[name.toUpperCase()]),{name:"stashbox_mr-top-mi-up_full-song_9x16_v02.mp4",renamed:true});
 assert.equal(nextFreeName(name,[name,name.replace("_v01","_v02")]).name,"stashbox_mr-top-mi-up_full-song_9x16_v03.mp4");
 assert.equal(nextFreeName("clip.mp4",["clip.mp4"]).name,"clip_v02.mp4");
 assert.equal(nextFreeName("clip_v009.mp4",["clip_v009.mp4"]).name,"clip_v010.mp4");
 assert.throws(()=>nextFreeName("x_v999.mp4",["x_v999.mp4"]),/No free version/);
});

test("same-content matches leave out the file itself and need a complete answer",()=>{
 const hash="b".repeat(64);
 const lookup={lookupComplete:true,contentHash:hash,matches:[
  {id:"a1",filename:"old.mp4",brandSlug:"stashbox",sourceFileId:"id:self",sourcePath:"/x/old.mp4",retiredAt:null},
  {id:"a2",filename:"twin.mp4",brandSlug:"elettro",sourceExternalId:"id:other",sourcePath:"/y/twin.mp4",retiredAt:"2026-01-01"}]};
 const matches=sameContentMatches(lookup,hash,"id:self");
 assert.deepEqual(matches.map(m=>m.id),["a2"]);
 assert.equal(matches[0].retired,true);
 assert.match(sameContentMessage(matches),/twin\.mp4.*a2.*brand elettro.*retired/);
 assert.equal(sameContentMatches({ok:true,assets:[]},hash,"id:self"),null); // an older backend: unknown, not "none"
 assert.equal(sameContentMatches({...lookup,contentHash:"c".repeat(64)},hash,"id:self"),null);
});

const ROOT="/1---elettro-brand-os/brands/stashbox/band/video/9x16/music-video";
const json=(statusCode,body)=>({statusCode,body:JSON.stringify(body)});
function fakeDb(rows){
 const queries=[];
 const client={
  async query(sql,params){queries.push({sql:sql.trim(),params});
   if(/^SELECT/.test(sql.trim()))return {rows};
   return {rows:[]};},
  async end(){}
 };
 return {queries,connectDatabase:async()=>client};
}
const verifyAt=(path,id="id:file0000001")=>async(_brand,asked)=>asked===path?json(200,{ok:true,id,path,name:path.split("/").pop()}):json(502,{ok:false});

test("relink points the asset with this Dropbox ID at its new path, and nothing else",async()=>{
 const newPath=ROOT+"/palm-trees/stashbox_palm-trees_full-song_9x16_v01.mp4";
 const db=fakeDb([{id:"asset-1",brandSlug:"stashbox",sourcePath:ROOT+"/stashbox_palm-trees_full-song_9x16_v01.mp4",sourceUrl:ROOT+"/stashbox_palm-trees_full-song_9x16_v01.mp4",
  sourceMetadata:{path:ROOT+"/stashbox_palm-trees_full-song_9x16_v01.mp4",contentHash:"h"},retiredAt:null}]);
 const result=await relinkMovedDropboxFile({brandSlug:"stashbox",path:newPath,confirmed:true},{verify:verifyAt(newPath),connectDatabase:db.connectDatabase,json});
 const body=JSON.parse(result.body);
 assert.equal(result.statusCode,200);
 assert.equal(body.updated,true);
 assert.equal(body.assetId,"asset-1");
 const update=db.queries.find(q=>q.sql.startsWith("UPDATE"));
 assert.deepEqual(update.params.slice(0,3),["asset-1",newPath,"stashbox_palm-trees_full-song_9x16_v01.mp4"]);
 assert.equal(JSON.parse(update.params[3]).path,newPath);
 assert.equal(JSON.parse(update.params[3]).contentHash,"h");
 assert.ok(!/approvalStatus|ingestStatus|tags|title/.test(update.sql)); // workflow state and metadata untouched
 assert.ok(db.queries.some(q=>q.sql==="COMMIT"));
});

test("relink refuses other brands, retired assets, unconfirmed calls and paths outside the brand",async()=>{
 const newPath=ROOT+"/x.mp4";
 const run=async(rows,body={brandSlug:"stashbox",path:newPath,confirmed:true})=>{
  const db=fakeDb(rows);
  const r=await relinkMovedDropboxFile(body,{verify:verifyAt(newPath),connectDatabase:db.connectDatabase,json});
  return {status:r.statusCode,body:JSON.parse(r.body),db};
 };
 assert.equal((await run([{id:"a",brandSlug:"elettro",sourcePath:"/p"}])).status,409);
 assert.equal((await run([{id:"a",brandSlug:"stashbox",sourcePath:"/p",retiredAt:"2026-01-01"}])).status,409);
 assert.equal((await run([{id:"a",brandSlug:"stashbox"},{id:"b",brandSlug:"stashbox"}])).status,409);
 assert.equal((await run([],{brandSlug:"stashbox",path:newPath})).status,400);
 assert.equal((await run([],{brandSlug:"stashbox",path:"/1---elettro-brand-os/brands/elettro/x.mp4",confirmed:true})).status,400);
 assert.equal((await run([],{brandSlug:"stashbox",path:ROOT+"/../x.mp4",confirmed:true})).status,400);
 const unregistered=await run([]);
 assert.equal(unregistered.body.registered,false);
 assert.ok(!unregistered.db.queries.some(q=>q.sql.startsWith("UPDATE")));
 const same=await run([{id:"a",brandSlug:"stashbox",sourcePath:newPath}]);
 assert.equal(same.body.updated,false);
});
