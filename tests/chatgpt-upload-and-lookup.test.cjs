// Regression tests for the ChatGPT stabilization sprint: wrong-brand asset
// lookups and accurate ChatGPT upload results. Modules load with mocked
// imports and a scripted fetch, so no AWS, Dropbox or registry call is made.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const ts=require('typescript');
const root=path.resolve(__dirname,'..');
const KEYMOCK={connectKeyHeaders:async(h={})=>({...h,'x-elettro-connect-key':'test-key'})};
function load(file,mocks={},globals={}){
 const source=fs.readFileSync(path.join(root,file),'utf8');
 const result=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},reportDiagnostics:true});
 assert.equal((result.diagnostics||[]).filter(d=>d.category===ts.DiagnosticCategory.Error).length,0,file);
 const module={exports:{}};
 vm.runInNewContext(result.outputText,{module,exports:module.exports,require:n=>n in mocks?mocks[n]:n==='@/lib/dev-api-key'?KEYMOCK:n==='@/lib/ai-mcp-file-move'?load('apps/web/lib/ai-mcp-file-move.ts'):require(n),
  Buffer,URL,URLSearchParams,Date,AbortSignal,Uint8Array,console,process:{env:{}},...globals},{filename:file});
 return module.exports;
}
const brands=[{id:'stashbox',dropboxRoot:'/1---elettro-brand-os/brands/stashbox'},{id:'elettro',dropboxRoot:'/1---elettro-brand-os/brands/elettro'}];
const secretsMock={SecretsManagerClient:class{async send(){return {SecretString:JSON.stringify({refresh_token:'r',app_key:'k',app_secret:'s'})};}},GetSecretValueCommand:class{}};
const json=(value,status=200)=>({ok:status<300,status,json:async()=>value,headers:new Map()});
// Answers the Dropbox token + get_metadata calls and the registry's same-content lookup that the
// gateway makes before registering; every other request goes to the test's own handler.
const SAME_HASH='a'.repeat(64);
function withDropbox(handler,{matches=[],lookup=true}={}){
 return async(url,options)=>{
  const u=String(url);
  if(u.includes('oauth2/token'))return json({access_token:'t'});
  if(u.includes('/2/files/get_metadata'))return json({'.tag':'file',id:'id:file0000001',path_display:JSON.parse(options.body).path,content_hash:SAME_HASH});
  if(u.includes('/assets?contentHash='))return json(lookup?{ok:true,lookupComplete:true,lookupVersion:1,contentHash:SAME_HASH,matchCount:matches.length,matches}:{ok:true,assets:[]});
  return handler(url,options);
 };
}
const {mcpErrorText}=load('apps/web/lib/ai-mcp-errors.ts');
const results=load('apps/web/lib/ai-mcp-upload-result.ts');
const identityModule=load('apps/web/lib/ai-mcp-dropbox-identity.ts');

// ---------- Wrong-brand lookups ----------
const ELETTRO_ASSET={id:'c2ec7a41-1cb6-43d4-a25b-eae925803b23',brandSlug:'elettro',filename:'epe-web-test.png',
 sourceType:'dropbox',sourcePath:'/1---elettro-brand-os/brands/elettro/test/epe-web-test.png',sourceFileId:'id:UM9GhyUcVDgAAAAAAAMEFg'};
function gateway(asset){
 return load('apps/web/lib/ai-gateway.ts',{'@aws-sdk/client-secrets-manager':secretsMock,'@/lib/brand-config':{brandConfigs:brands,gatewayBrandConfigs:brands}},
  {fetch:async url=>url.includes('/assets?id=')?json(asset?{ok:true,asset}:{ok:true,asset:null}):json({ok:false},500)});
}
for(const action of ['get_asset','inspect_global_dropbox_id','inspect_registered_asset']){
 test(`${action}: wrong brand is a 404 that records the real brand without putting it in the message`,async()=>{
  const g=gateway(ELETTRO_ASSET);
  const error=await g.executeAiGateway({action,scope:'brand',brandSlug:'stashbox',assetId:ELETTRO_ASSET.id}).then(()=>null,e=>e);
  assert.ok(error instanceof g.GatewayError);
  assert.equal(error.status,404);
  assert.equal(error.actualBrandSlug,'elettro');
  assert.doesNotMatch(error.message,/elettro/);
 });
}
test('get_asset in the correct brand still returns the asset',async()=>{
 const result=await gateway(ELETTRO_ASSET).executeAiGateway({action:'get_asset',scope:'brand',brandSlug:'elettro',assetId:ELETTRO_ASSET.id});
 assert.equal(result.ok,true);assert.equal(result.asset.brandSlug,'elettro');
});
test('a missing asset carries no brand hint',async()=>{
 for(const asset of [null,{}]){
  const error=await gateway(asset).executeAiGateway({action:'get_asset',scope:'brand',brandSlug:'stashbox',assetId:ELETTRO_ASSET.id}).then(()=>null,e=>e);
  assert.ok(error);assert.equal(error.actualBrandSlug,undefined);
 }
});
test('MCP error text reveals the real brand only to callers authorized for it',()=>{
 const error={message:'Asset not found in selected brand',actualBrandSlug:'elettro'};
 assert.match(mcpErrorText(error,['stashbox','elettro']),/registered under brand "elettro"; retry with brandSlug "elettro"/);
 assert.equal(mcpErrorText(error,['stashbox']),'Asset not found in selected brand');
 assert.equal(mcpErrorText({message:'Asset not found in selected brand'},['stashbox','elettro']),'Asset not found in selected brand');
 assert.equal(mcpErrorText({message:'x',actualBrandSlug:42},['stashbox']),'x');
});
test('MCP route formats gateway errors with the caller\'s own brand scope',()=>{
 const route=fs.readFileSync(path.join(root,'apps/web/app/api/mcp/route.ts'),'utf8');
 assert.match(route,/mcpErrorText\(error,identity\.brandSlugs\)/);
});

// ---------- ChatGPT upload results ----------
const FOLDER='/1---elettro-brand-os/brands/stashbox/graphics';
const BYTES=Buffer.from('elettro-test-image');
const {dropboxContentHash}=load('apps/web/lib/ai-mcp-upload.ts',uploadMocks({}));
const HASH=dropboxContentHash(BYTES);
const TARGET=FOLDER+'/new.png';
const FILE_META={id:'id:AAAAAAAAAAAAAAAAAAAAAA',path_display:TARGET,size:BYTES.length,content_hash:HASH,name:'new.png'};
const ASSET_ID='00112233-4455-6677-8899-aabbccddeeff';

function uploadMocks(gatewayCalls,gatewayBehavior={}){
 return {
  '@aws-sdk/client-secrets-manager':secretsMock,
  '@/lib/brand-config':{brandConfigs:brands,gatewayBrandConfigs:brands},
  '@/lib/asset-ai-enrichment':{enrichAfterRegistrationIfEnabled:async()=>{(gatewayCalls.enrich||=[]).push(1);return {attempted:false};}},
  '@/lib/ai-mcp-intake':{validChatFile:f=>f,mediaType:()=> 'image/png',
   verifyIntakePlan:async()=>({brandSlug:'stashbox',folder:FOLDER,filename:'new.png',mimeType:'image/png',
    metadata:{title:'New',tags:['a'],priority:'normal'}})},
  '@/lib/ai-mcp-file-hosts':{approvedChatGptFileHost:()=>true},
  '@/lib/ai-mcp-dropbox-identity':identityModule,
  '@/lib/ai-mcp-upload-result':results,
  '@/lib/ai-gateway':{GatewayError:class extends Error{constructor(s,m){super(m);this.status=s;}},
   executeAiGateway:async args=>{
    (gatewayCalls.list||=[]).push(args.action);
    const behave=gatewayBehavior[args.action];
    if(behave==='throw')throw new Error('gateway failure');
    if(args.action==='inspect_global_dropbox_id')return {ok:true,globalLookupVerified:behave!=='unverified'};
    if(args.action==='inspect_registered_asset')return {ok:true,verificationStatus:behave==='unverified'?'source_missing':'registered_in_dropbox'};
    return {ok:true};
   }}
 };
}
// Scripted Dropbox + registry. `dropbox` options choose the scenario.
function upload({duplicate=null,targetExists=null,uploadResponse=FILE_META,storedResponse=FILE_META,registry={ok:true,asset:{id:ASSET_ID}},gatewayBehavior={}}={}){
 const calls={dropboxUploads:[],registry:[]};
 const module=load('apps/web/lib/ai-mcp-upload.ts',uploadMocks(calls,gatewayBehavior),{fetch:async(url,options={})=>{
  if(url.startsWith('https://files.chatgpt.test/'))return new Response(BYTES);
  if(url.endsWith('/oauth2/token'))return json({access_token:'t'});
  if(url.includes('/files/list_folder'))return json({entries:duplicate?[{'.tag':'file',...duplicate}]:[],has_more:false,cursor:'c'});
  if(url.endsWith('/files/get_metadata')){
   const asked=JSON.parse(options.body).path;
   if(asked.startsWith('id:'))return json(storedResponse);
   return targetExists?json(targetExists):json({error:{'.tag':'path',path:{'.tag':'not_found'}}},409);
  }
  if(url.endsWith('/files/upload')){calls.dropboxUploads.push(JSON.parse(options.headers['dropbox-api-arg']));return json(uploadResponse);}
  if(url.endsWith('/assets/bulk-update')){calls.registry.push(JSON.parse(options.body));return registry?json(registry):json({ok:false},500);}
  throw new Error('unexpected fetch '+url);
 }});
 const args={confirmed:true,planToken:'plan.sig',file:{download_url:'https://files.chatgpt.test/file',file_id:'f'}};
 const identity={clientId:'chatgpt_oauth',brandSlugs:['stashbox','elettro'],permissions:['assets:upload']};
 return {calls,run:()=>module.uploadApprovedChatFile(args,identity)};
}
function assertNotSuccess(result){
 assert.equal(result.ok,false);
 assert.equal(result.transferComplete,false);
 assert.equal(result.identityVerified,false);
 assert.match(result.message,/^UPLOAD NOT (COMPLETE|VERIFIED)\./);
 assert.match(result.message,/Do not report this upload as successful/);
 assert.doesNotMatch(result.message,/registration completed/i);
}

test('successful registration is reported only after every verification passes',async()=>{
 const {calls,run}=upload();
 const result=await run();
 assert.equal(result.ok,true);assert.equal(result.status,'uploaded');assert.equal(result.transferComplete,true);
 assert.equal(result.registered,true);assert.equal(result.identityVerified,true);
 assert.equal(result.assetId,ASSET_ID);assert.equal(result.reusedExistingFile,false);assert.equal(result.alreadyRegistered,false);
 assert.deepEqual(calls.list,['list_folders','update_asset_metadata','inspect_global_dropbox_id','inspect_registered_asset']);
 const put=calls.dropboxUploads[0];
 assert.equal(put.mode,'add');assert.equal(put.autorename,false);assert.equal(put.strict_conflict,true);
 assert.equal(calls.registry[0].action,'complete-dropbox-upload');assert.equal(calls.registry[0].brandSlug,'stashbox');
});
test('Dropbox upload FileMetadata without .tag is accepted (02:27 UTC failure regression)',async()=>{
 assert.equal('.tag' in FILE_META,false);
 const result=await upload({uploadResponse:FILE_META,storedResponse:FILE_META}).run();
 assert.equal(result.ok,true);
});
test('a Dropbox response that does not match the bytes stops before any registry record',async()=>{
 const {calls,run}=upload({uploadResponse:{...FILE_META,content_hash:'b'.repeat(64)}});
 await assert.rejects(run(),/did not match the requested file/);
 assert.equal(calls.registry.length,0);
});
test('a stored-file check mismatch after upload also stops before registration',async()=>{
 const {calls,run}=upload({storedResponse:{...FILE_META,size:1}});
 await assert.rejects(run(),/stored file verification failed/);
 assert.equal(calls.registry.length,0);
});
test('duplicate bytes already in the brand are reused, never uploaded twice',async()=>{
 const existing={...FILE_META,id:'id:BBBBBBBBBBBBBBBBBBBBBB',path_display:FOLDER+'/older-copy.png'};
 const {calls,run}=upload({duplicate:existing,registry:{ok:true,alreadyRegistered:true,asset:{id:ASSET_ID}}});
 const result=await run();
 assert.equal(calls.dropboxUploads.length,0);
 assert.equal(result.ok,true);assert.equal(result.reusedExistingFile,true);assert.equal(result.alreadyRegistered,true);
 assert.equal(result.dropboxFileId,existing.id);assert.equal(calls.registry[0].path,existing.path_display);
});
test('an existing target filename with different bytes is refused without overwrite or registration',async()=>{
 const {calls,run}=upload({targetExists:{...FILE_META,content_hash:'c'.repeat(64)}});
 await assert.rejects(run(),/different bytes; no overwrite/);
 assert.equal(calls.dropboxUploads.length,0);assert.equal(calls.registry.length,0);
});
test('registry failure after Dropbox storage is reported as not registered',async()=>{
 for(const registry of [null,{ok:true,asset:{}}]){
  const result=await upload({registry}).run();
  assertNotSuccess(result);
  assert.equal(result.status,'registration_pending');assert.equal(result.registered,false);
  assert.equal(result.dropboxFileId,FILE_META.id);
 }
});
for(const [label,behavior,step] of [
 ['metadata update throws',{update_asset_metadata:'throw'},'metadata'],
 ['global Dropbox ID unverified',{inspect_global_dropbox_id:'unverified'},'global_identity'],
 ['global Dropbox ID check throws',{inspect_global_dropbox_id:'throw'},'global_identity'],
 ['Dropbox location unverified',{inspect_registered_asset:'unverified'},'dropbox_location'],
]){
 test(`verification failure (${label}) is never reported as success`,async()=>{
  const {calls,run}=upload({gatewayBehavior:behavior});
  const result=await run();
  assertNotSuccess(result);
  assert.equal(result.status,'verification_failed');assert.equal(result.failedStep,step);
  assert.equal(result.registered,true);assert.equal(result.assetId,ASSET_ID);
  assert.equal(calls.enrich,undefined,'no enrichment after a failed verification');
 });
}
test('result builders: only uploadComplete is ok, and failures carry no success wording',()=>{
 const file={brandSlug:'stashbox',dropboxFileId:'id:x',dropboxPath:'/p'};
 assert.equal(results.uploadComplete(file,ASSET_ID,false,{}).ok,true);
 assertNotSuccess(results.registrationPending(file));
 for(const step of ['metadata','global_identity','dropbox_location'])
  assertNotSuccess(results.verificationFailed(file,ASSET_ID,step));
});

test('existing-file registration sends validated metadata to the atomic backend and returns its asset ID',async()=>{
 const calls=[];
 const g=load('apps/web/lib/ai-gateway.ts',{
  '@aws-sdk/client-secrets-manager':secretsMock,
  '@/lib/brand-config':{gatewayBrandConfigs:[{id:'therasbox',dropboxRoot:'/1---elettro-brand-os/brands/therasbox'}]}
 },{fetch:withDropbox(async(url,options)=>{
  calls.push([url,JSON.parse(options.body)]);
  const created=calls.length===1?1:0;
  return json({ok:true,created,dropboxFileId:'id:testposter01',asset:{
   id:ELETTRO_ASSET.id,ingestStatus:'raw',enrichmentStatus:'pending',approvalStatus:'needs_review'
  }});
 })});
 const args={action:'register_existing_asset',brandSlug:'therasbox',
  path:'/1---elettro-brand-os/brands/therasbox/images/9x16/group1/trainwreck-poster.png',
  metadata:{title:'Trainwreck Poster',tags:['9x16']}};
 await assert.rejects(g.executeAiGateway(args),/Explicit confirmation/);
 await assert.rejects(g.executeAiGateway({...args,confirmed:true,metadata:{approvalStatus:'approved'}}),/Unsupported metadata/);
 assert.equal(calls.length,0);
 const first=await g.executeAiGateway({...args,confirmed:true});
 const retry=await g.executeAiGateway({...args,confirmed:true});
 assert.equal(first.assetId,ELETTRO_ASSET.id);
 assert.equal(first.approvalStatus,'needs_review');
 assert.equal(first.metadataUpdated,true);
 assert.equal(retry.assetId,first.assetId);
 assert.equal(retry.alreadyRegistered,true);
 assert.equal(retry.metadataUpdated,false);
 assert.equal(calls.length,2);
 assert.ok(calls.every(([url])=>url.endsWith('/assets/bulk-update')));
 assert.deepEqual(calls[0][1],{
  action:'register-existing-dropbox-asset',brandSlug:args.brandSlug,path:args.path,
  metadata:args.metadata,confirmed:true
 });
});

test('MCP HTTP lists registration for scoped writers and dispatches an approved brand request',async()=>{
 const writer={clientId:'chatgpt_private',brandSlugs:['therasbox'],permissions:['assets:read','assets:register']};
 const reader={...writer,permissions:['assets:read']};
 const calls=[];
 const g=load('apps/web/lib/ai-gateway.ts',{
  '@aws-sdk/client-secrets-manager':secretsMock,
  '@/lib/brand-config':{gatewayBrandConfigs:[{id:'therasbox',dropboxRoot:'/1---elettro-brand-os/brands/therasbox'}]}
 },{fetch:withDropbox(async(_url,options)=>{
  calls.push(JSON.parse(options.body));
  return json({ok:true,created:1,dropboxFileId:'id:videofile01',asset:{
   id:ELETTRO_ASSET.id,ingestStatus:'raw',enrichmentStatus:'pending',approvalStatus:'needs_review'
  }});
 })});
 const unusedModules=['ai-mcp-claude-upload','ai-gateway-batch','ai-mcp-intake','ai-mcp-upload','ar-gateway'];
 const route=load('apps/web/app/api/mcp/route.ts',{
  ...Object.fromEntries(unusedModules.map(name=>['@/lib/'+name,{}])),
  '@/lib/ai-mcp-register-batch':load('apps/web/lib/ai-mcp-register-batch.ts'),
  '@/lib/cognito-auth':{},
  '@/lib/ai-mcp-oauth':{},
  '@/lib/ai-mcp-errors':{mcpErrorText},
  '@/lib/ai-mcp-auth':{
   authorizeMcp:async token=>token==='Bearer writer'?writer:reader,
   requireMcpScope(identity,permission,brand){
    assert.ok(identity.permissions.includes(permission));
    assert.ok(identity.brandSlugs.includes(brand));
   },
   McpAuthorizationError:class extends Error {}
  },
  '@/lib/ai-mcp-tools':load('apps/web/lib/ai-mcp-tools.ts'),
  '@/lib/ai-gateway':g
 },{console:{info(){},error(){},warn(){}}});
 const rpc=async(token,method,params)=>{
  const response=await route.POST(new Request('https://local.test/api/mcp',{
   method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
   body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})
  }));
  assert.equal(response.status,200);
  return response.json();
 };
 const name='elettro_register_existing_brand_asset';
 assert.ok((await rpc('writer','tools/list')).result.tools.some(tool=>tool.name===name));
 assert.ok(!(await rpc('reader','tools/list')).result.tools.some(tool=>tool.name===name));
 const args={brandSlug:'therasbox',confirmed:true,
  path:'/1---elettro-brand-os/brands/therasbox/videos/9x16/song-promo-40sec/01_Cereal_Milk_WITH_AUDIO.mp4'};
 assert.equal((await rpc('reader','tools/call',{name,arguments:args})).error.code,-32601);
 assert.equal((await rpc('writer','tools/call',{name,arguments:args})).result.isError,true);
 assert.equal(calls.length,0);
 const reply=await rpc('writer','tools/call',{name,arguments:{...args,metadata:{title:'Cereal Milk'}}});
 assert.equal(reply.result.isError,false);
 assert.equal(reply.result.structuredContent.assetId,ELETTRO_ASSET.id);
 assert.equal(reply.result.structuredContent.approvalStatus,'needs_review');
 assert.equal(calls[0].metadata.title,'Cereal Milk');
 // The batch tool goes through the same permission gate and the same single-file registration action.
 const batch='elettro_register_brand_files';
 const batchArgs={brandSlug:'therasbox',confirmed:true,items:[{path:args.path,metadata:{title:'Cereal Milk'}}]};
 assert.ok(!(await rpc('reader','tools/list')).result.tools.some(tool=>tool.name===batch));
 assert.equal((await rpc('reader','tools/call',{name:batch,arguments:batchArgs})).error.code,-32601);
 const before=calls.length;
 const batchReply=await rpc('writer','tools/call',{name:batch,arguments:batchArgs});
 assert.equal(calls[before].action,'register-existing-dropbox-asset');
 assert.equal(calls[before].brandSlug,'therasbox');
 assert.equal(batchReply.result.structuredContent.outcomes[0].outcome,'registered');
 assert.equal(batchReply.result.structuredContent.outcomes[0].reviewLabel,'Needs Final Review');
});

test('registration refuses a file whose identical bytes are already registered, unless the copy is confirmed',async()=>{
 const twin={id:'11111111-2222-4333-8444-555555555555',filename:'old-name.mp4',brandSlug:'therasbox',
  sourceFileId:'id:otherfile001',sourcePath:'/1---elettro-brand-os/brands/therasbox/videos/old-name.mp4',retiredAt:null,approvalStatus:'approved'};
 const self={...twin,id:'99999999-2222-4333-8444-555555555555',sourceFileId:'id:file0000001'};
 const calls=[];
 const make=opts=>load('apps/web/lib/ai-gateway.ts',{
  '@aws-sdk/client-secrets-manager':secretsMock,
  '@/lib/brand-config':{gatewayBrandConfigs:[{id:'therasbox',dropboxRoot:'/1---elettro-brand-os/brands/therasbox'}]}
 },{fetch:withDropbox(async(url,options)=>{
  if(String(url).includes('dropboxFileId='))return json({ok:true,lookupComplete:true,lookupVersion:2,dropboxFileId:'id:file0000001',
   queryBrandSlug:'therasbox',matchCount:0,matches:[],uniquenessIndexValid:true,identityCheckValidated:true});
  calls.push(JSON.parse(options.body));
  return json({ok:true,created:1,dropboxFileId:'id:file0000001',asset:{id:ELETTRO_ASSET.id,approvalStatus:'needs_review'}});},opts)});
 const args={action:'register_existing_asset',brandSlug:'therasbox',confirmed:true,
  path:'/1---elettro-brand-os/brands/therasbox/videos/new-name.mp4',metadata:{title:'New name'}};
 await assert.rejects(make({matches:[twin]}).executeAiGateway(args),e=>e.status===409&&/identical bytes/.test(e.message)&&e.message.includes(twin.id));
 assert.equal(calls.length,0);
 // The file's own row never counts as a duplicate of itself.
 assert.equal((await make({matches:[self]}).executeAiGateway(args)).contentCheck,'no_same_content');
 // An intended copy goes through when the caller says so.
 assert.equal((await make({matches:[twin]}).executeAiGateway({...args,allowSameContent:true})).contentCheck,'skipped_by_request');
 // A backend without the lookup does not block registration; it says the check was unavailable.
 assert.equal((await make({lookup:false}).executeAiGateway(args)).contentCheck,'unavailable');
 assert.equal(calls.length,3);
 // The read-only check reports the twin and marks the file unsafe to register.
 const g=make({matches:[twin]});
 const check=await g.executeAiGateway({action:'inspect_brand_registration',brandSlug:'therasbox',path:args.path});
 assert.equal(check.contentCheck,'same_content_registered');
 assert.equal(check.safeToRegister,false);
 assert.equal(check.sameContentRegistered[0].id,twin.id);
});

test('move_file renames instead of overwriting, keeps the file ID and relinks the registered asset',async()=>{
 const R='/1---elettro-brand-os/brands/stashbox/band/video/9x16/music-video';
 const src=R+'/stashbox_mr-top-mi-up_full-song_9x16_v01.mp4';
 const dest=R+'/mr-top-mi-up';
 const calls=[];
 const make=({destEntries,registered=true,moveStatus=200,relinkOk=true})=>load('apps/web/lib/ai-gateway.ts',{
  '@aws-sdk/client-secrets-manager':secretsMock,
  '@/lib/brand-config':{gatewayBrandConfigs:[{id:'stashbox',dropboxRoot:'/1---elettro-brand-os/brands/stashbox'}]}
 },{fetch:async(url,options)=>{
  const u=String(url);
  if(u.includes('oauth2/token'))return json({access_token:'t'});
  const body=options.body&&!u.includes('oauth2')?JSON.parse(options.body):null;
  calls.push([u,body]);
  if(u.endsWith('/get_metadata'))return body.path===src
   ?json({'.tag':'file',id:'id:newversion01',name:src.split('/').pop(),path_display:src,content_hash:'1'.repeat(64)})
   :json({'.tag':'folder',id:'id:folder00001',path_display:dest});
  if(u.endsWith('/list_folder'))return json({entries:destEntries,has_more:false,cursor:''});
  if(u.endsWith('/move_v2'))return moveStatus===200?json({metadata:{id:'id:newversion01',path_display:body.to_path}}):json({},moveStatus);
  if(u.includes('dropboxFileId='))return json({ok:true,lookupComplete:true,lookupVersion:2,dropboxFileId:'id:newversion01',queryBrandSlug:'stashbox',
   matchCount:registered?1:0,matches:registered?[{id:ELETTRO_ASSET.id,brandSlug:'stashbox',filename:'x.mp4',sourceType:'dropbox',sourceExternalId:'id:newversion01',retiredAt:null}]:[],
   uniquenessIndexValid:true,identityCheckValidated:true});
  if(u.endsWith('/assets/bulk-update'))return relinkOk?json({ok:true,updated:true,assetId:ELETTRO_ASSET.id}):json({ok:false},500);
  throw new Error('unexpected '+u);
 }});
 const args={action:'move_file',brandSlug:'stashbox',path:src,parentPath:dest};
 const older={'.tag':'file',id:'id:oldversion01',name:'stashbox_mr-top-mi-up_full-song_9x16_v01.mp4',content_hash:'2'.repeat(64)};
 const g=make({destEntries:[older]});
 await assert.rejects(g.executeAiGateway(args),/Explicit confirmation/);
 await assert.rejects(g.executeAiGateway({...args,confirmed:true,parentPath:'/1---elettro-brand-os/brands/elettro/x'}),e=>e.status===403||e.status===400);
 await assert.rejects(g.executeAiGateway({...args,confirmed:true,newName:'renamed.mov'}),/keep the file extension/);
 calls.length=0;
 const result=await g.executeAiGateway({...args,confirmed:true});
 assert.equal(result.path,dest+'/stashbox_mr-top-mi-up_full-song_9x16_v02.mp4');
 assert.equal(result.nameChangedToAvoidOverwrite,true);
 assert.equal(result.dropboxFileId,'id:newversion01');
 assert.equal(result.asset.assetId,ELETTRO_ASSET.id);
 assert.equal(result.asset.pathUpdated,true);
 const move=calls.find(([u])=>u.endsWith('/move_v2'))[1];
 assert.deepEqual(move,{from_path:'id:newversion01',to_path:dest+'/stashbox_mr-top-mi-up_full-song_9x16_v02.mp4',autorename:false,allow_shared_folder:false,allow_ownership_transfer:false});
 const relink=calls.find(([u])=>u.endsWith('/assets/bulk-update'))[1];
 assert.deepEqual(relink,{action:'relink-moved-dropbox-file',brandSlug:'stashbox',path:result.path,confirmed:true});
 // An identical file already in the folder: nothing moves.
 calls.length=0;
 await assert.rejects(make({destEntries:[{...older,content_hash:'1'.repeat(64)}]}).executeAiGateway({...args,confirmed:true}),e=>e.status===409&&/identical/.test(e.message));
 assert.ok(!calls.some(([u])=>u.endsWith('/move_v2')));
 // An unregistered file just moves; a relink that fails still reports the move, and says the sync will fix the path.
 assert.equal((await make({destEntries:[],registered:false}).executeAiGateway({...args,confirmed:true})).asset,null);
 const late=await make({destEntries:[],relinkOk:false}).executeAiGateway({...args,confirmed:true});
 assert.equal(late.moved,true);
 assert.equal(late.asset.pathUpdated,false);
 assert.match(late.asset.note,/Do not move it again/);
 // Dropbox refusing the move is a clean 409, nothing changed.
 await assert.rejects(make({destEntries:[],moveStatus:409}).executeAiGateway({...args,confirmed:true}),e=>e.status===409);
});
