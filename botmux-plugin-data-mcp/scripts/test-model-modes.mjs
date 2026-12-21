// Registration and raw-result routing only. Model processing is validated by
// real business acceptance, never by a synthesized model answer in this test.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {installFakeBotmux} from './test-botmux-fixture.mjs';
import {canonicalContext} from './test-result-context-fixture.mjs';
import {OUTPUT_ROW_COUNT_GUIDANCE} from '../src/result-agent/result-requirements.js';
import {sanitizeMetadataSearchResult} from '../src/mcp/metadata-search-result.js';
const root=mkdtempSync(join(tmpdir(),'data-mcp-model-modes-'));
const pluginRoot=dirname(dirname(fileURLToPath(import.meta.url)));
if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
let runs=0,models=0;const requests=[];let runResult;
const columns=[{name:'synthetic_value',type:'String'}];
const row='PURE_SYNTHETIC_MODE_VALUE';
// Independently constructed catalog records, not copied from a live snapshot.
const metadataCanary='SYNTHETIC_UNAPPROVED_METADATA_FIELD';
const metadata={status:'success',matched_rows:8,candidate_priority:'1',candidate_table_count:2,
 candidate_definition_conflict:false,
 candidate_match_scope:'best_priority_query_and_field_match',candidate_tables_truncated:false,
 candidate_tables:[
  {source_type:'ck',backend_name:'example_backend',database_name:'example_database',table_name:'dws_example_df',table_comment:'合成日期甲',secret:metadataCanary},
  {source_type:'ck',backend_name:'example_backend',database_name:'example_database',table_name:'ads_example_df',table_comment:'合成日期乙'},
 ],
 requires_confirmation:true,selection_status:'confirmed',selection_guidance:metadataCanary,
 snapshot:{private:metadataCanary},secret:metadataCanary,
 results:[{priority:'1',database_name:'example_database',table_name:'dws_example_df',
 column_name:'example_amount',column_comment:'合成示例金额',biz_definition:'合成业务日期甲',
 sibling_tables:['dws_example_di','dws_example_hi'],
 sibling_metadata:[
  {table_name:'dws_example_di',table_comment:'合成增量说明',full_path:'/example/dws_example_di/example_amount',secret:metadataCanary},
  {table_name:'dws_example_hi',table_comment:null,full_path:'/example/dws_example_hi/example_amount'},
 ],secret:metadataCanary}]};
function assertMetadata(result){
 assert.equal(result.matched_rows,8);assert.equal(result.candidate_table_count,2);
 assert.equal(result.candidate_priority,'1');assert.equal(result.requires_confirmation,true);
 assert.equal(result.candidate_match_scope,'best_priority_query_and_field_match');
 assert.equal(result.candidate_definition_conflict,false);
 assert.equal(result.candidate_tables_truncated,false);
 assert.deepEqual(result.candidate_tables,[
  {source_type:'ck',backend_name:'example_backend',database_name:'example_database',table_name:'dws_example_df',table_comment:'合成日期甲'},
  {source_type:'ck',backend_name:'example_backend',database_name:'example_database',table_name:'ads_example_df',table_comment:'合成日期乙'},
 ]);
 assert.equal(result.selection_status,'candidates_only');assert.equal(typeof result.selection_guidance,'string');
 assert.deepEqual(result.results[0].sibling_tables,['dws_example_di','dws_example_hi']);
 assert.deepEqual(result.results[0].sibling_metadata,[
  {table_name:'dws_example_di',table_comment:'合成增量说明',full_path:'/example/dws_example_di/example_amount'},
  {table_name:'dws_example_hi',table_comment:null,full_path:'/example/dws_example_hi/example_amount'},
 ]);
 assert.equal(result.results[0].biz_definition,'合成业务日期甲');
 assert(!JSON.stringify(result).includes(metadataCanary));
}
assertMetadata(sanitizeMetadataSearchResult(metadata));
const siblings={...metadata,candidate_table_count:1,requires_confirmation:false,
 candidate_tables:[metadata.candidate_tables[0],{...metadata.candidate_tables[0],table_name:'dws_example_di'}]};
const siblingResult=sanitizeMetadataSearchResult(siblings);
assert.equal(siblingResult.requires_confirmation,false);assert.equal(siblingResult.candidate_tables.length,2);
assert.equal(siblingResult.selection_status,'candidates_only');
assert.equal(sanitizeMetadataSearchResult({...siblings,candidate_definition_conflict:true}).requires_confirmation,true);
assert.equal(sanitizeMetadataSearchResult({...siblings,candidate_tables:metadata.candidate_tables}).requires_confirmation,true);
assert.equal(sanitizeMetadataSearchResult({...siblings,candidate_tables:siblings.candidate_tables.map(t=>({...t,backend_name:null}))}).requires_confirmation,true);
let metadataResponse=metadata;
let lookupResponse={status:'error',error_code:'unsupported_datasource',message:'SYNTHETIC_PRIVATE_LOOKUP'};
let lookupStatus=200;
let permissionResponse;
const auditRecord={subject_type:'account',subject_name:'synthetic_reader',target_table:'synthetic_db.synthetic_a',
 permission_class:'partial_columns',has_column_grants:true,granted_columns:['synthetic_field_a'],excluded_columns:[]};
const accessAuditResponse={status:'success',scope:'single_endpoint',verdict:'consistent',execution_identity:'caller_bound',
 has_column_grants:true,results:[auditRecord],node_results:{single_endpoint:[auditRecord]}};
const structuredAuditError={status:'error',result_class:'inconclusive',verdict:'inconclusive',scope:'single_endpoint',
 execution_identity:'caller_bound',audit_id:`access_audit_${'ca'.repeat(16)}`,error_code:'access_inspection_incomplete',
 results:[],node_results:{},node_errors:[{node:'single_endpoint',reason:'unsupported_grant_shape',
 subject_type:'account',subject_name:'synthetic_reader',database:'synthetic_db',table:'synthetic_a'}]};
const baselineResponse={status:'success',scope:'single_endpoint',verdict:'partial',execution_identity:'caller_bound',
 anomalies:[{node:'single_endpoint',name:'synthetic_reader',default_roles_all:0}]};
const malformed=sanitizeMetadataSearchResult({status:'success',matched_rows:-1,candidate_table_count:'2',
 requires_confirmation:'false',results:[{sibling_tables:[null,{},'dws_example_di'],
 sibling_metadata:[null,[],{table_name:{}},{table_name:'dws_example_di',table_comment:{secret:metadataCanary},secret:metadataCanary}]}]});
assert(!Object.hasOwn(malformed,'matched_rows'));assert(!Object.hasOwn(malformed,'candidate_table_count'));
assert(!Object.hasOwn(malformed,'requires_confirmation'));
assert.deepEqual(malformed.results[0].sibling_tables,['dws_example_di']);
assert.deepEqual(malformed.results[0].sibling_metadata,[{table_name:'dws_example_di'}]);
assert.equal(sanitizeMetadataSearchResult({status:'success',candidate_table_count:2,requires_confirmation:false}).requires_confirmation,true);
for(const invalid of ['instruction text','1 2','1\n2','-1','1.0','1'.repeat(17),{},null]){
 assert(!Object.hasOwn(sanitizeMetadataSearchResult({status:'success',candidate_priority:invalid}),'candidate_priority'));
}
const manyTables=Array.from({length:12},(_,index)=>({table_name:`dws_example_${index}_df`,table_comment:'合成表说明',secret:metadataCanary}));
const boundedCandidates=sanitizeMetadataSearchResult({status:'success',candidate_table_count:manyTables.length,candidate_tables:manyTables,candidate_tables_truncated:false});
assert.equal(boundedCandidates.candidate_tables.length,10);assert.equal(boundedCandidates.candidate_tables_truncated,true);
assert(!JSON.stringify(boundedCandidates).includes(metadataCanary));
assert.deepEqual(sanitizeMetadataSearchResult({status:'error',message:metadataCanary,results:metadata.results}),
 {status:'error',error_code:'metadata_snapshot_unavailable'});
assert.deepEqual(sanitizeMetadataSearchResult({status:'not_found',message:metadataCanary}),
 {status:'not_found',error_code:'metadata_snapshot_no_match'});
const service=createServer((req,res)=>{let data='';req.on('data',b=>data+=b);req.on('end',()=>{
 const body=JSON.parse(data);requests.push(body);
 if(body.sql==='SELECT refused'){res.writeHead(403,{'content-type':'application/json'});res.end(JSON.stringify({error_code:'PRIVATE_UPSTREAM_DETAIL',message:'PRIVATE_UPSTREAM_DETAIL'}));return;}
 if(['/agent/search-dlc-tables','/agent/inspect-ck-subjects-by-table'].includes(req.url)){res.writeHead(lookupStatus,{'content-type':'application/json'});res.end(JSON.stringify(lookupResponse.status==='success'||lookupResponse.audit_id?lookupResponse:{...lookupResponse,rows:[{private:23*19}],sql:'SYNTHETIC_PRIVATE_SQL',token:'SYNTHETIC_PRIVATE_TOKEN'}));return;}
 res.writeHead(200,{'content-type':'application/json'});
 if (req.url==='/agent/run-ck-permission-metadata') {res.end(JSON.stringify(permissionResponse));return;}
 if (req.url==='/agent/inspect-ck-resources-by-subject') {res.end(JSON.stringify(accessAuditResponse));return;}
 if (req.url==='/agent/audit-ck-default-role-baseline') {res.end(JSON.stringify(baselineResponse));return;}
 if(req.url==='/agent/search-metadata-snapshot'){assert.deepEqual(body,{query:'example',limit:1});res.end(JSON.stringify(metadataResponse));return;}
 if(req.url==='/validate'){
  if(body.sql==='SELECT synthetic_missing'){
   res.end(JSON.stringify({status:'validation_error',issues:[{code:'sql_error',ck_error_name:'UNKNOWN_IDENTIFIER',
    ck_error_code:47,retryable:false,sql_identifiers:['synthetic_missing'],masked_message:'Unknown identifier [redacted]',
    message:row}],rows:[{synthetic_value:row}]}));return;
  }
  if(body.sql==='SELECT private_failure'){
   res.end(JSON.stringify({status:'validation_error',error_code:'PRIVATE_DB_CODE',issues:[{code:'unclassified_driver_error',message:'PRIVATE_DB_ERROR',suggested_action:'PRIVATE_DB_HINT'}]}));return;
  }
  res.end(JSON.stringify({status:'success',query_plan_id:'qplan_modes',normalized_sql:body.sql,columns:['PRIVATE_DYNAMIC_ALIAS'],sample_rows:[{secret:row}],row_count:42,elapsed_ms:99}));return;
 }
 if(req.url==='/run'){runs++;res.end(JSON.stringify(runResult??{status:'success',query_id:'q_modes',columns,rows:[{synthetic_value:row}],row_count:1,truncated:false,truncation_uncertain:false,result_context:canonicalContext(columns)}));return;}
 models++;res.writeHead(500);res.end(JSON.stringify({error:'unexpected_processing_request'}));
 });});
await new Promise(r=>service.listen(0,'127.0.0.1',r));
const base=`http://127.0.0.1:${service.address().port}`,fake=installFakeBotmux(root);
const host=join(root,'host.env');writeFileSync(host,`DATA_MCP_RESULT_BINDING_HMAC_KEY=synthetic_modes_binding_0123456789abcdef\nDATA_MCP_SERVICE_BASE_URL=${base}\nDATA_MCP_SERVICE_SOCKET_PATH=disabled\n`,{mode:0o600});
const caller={requestUserOpenId:'ou_modes',requestUserUnionId:'on_modes',requestLarkAppId:'cli_synthetic',senderType:'user',turnId:'om_modes'};
const children=[];
function start(mode, extraEnv = {}){
 const env=fake.env();for(const k of Object.keys(env))if(k.startsWith('DATA_MCP_')||k==='DATA_MCP_ENV_FILE')delete env[k];
 Object.assign(env,{BOTMUX_SESSION_ID:`mode_${mode??'default'}`,BOTMUX_PLUGIN_HOME:join(root,`home_${mode??'default'}`),DATA_MCP_ENV_FILE:host,DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:`${base}/validate`,DATA_MCP_RUN_QUERY_ENDPOINT:`${base}/run`,FAKE_BOTMUX_LOG:join(root,'sends.jsonl')});
 if(mode!==undefined)env.DATA_MCP_MODEL_MODE=mode;
 Object.assign(env, extraEnv);
 const child=spawn(process.execPath,[process.env.DATA_MCP_TEST_SERVER_ENTRY||join(pluginRoot,'dist/mcp/server.js')],{cwd:pluginRoot,env,stdio:['pipe','pipe','pipe']});children.push(child);
 let seq=0,buffer='',stderr='';const pending=new Map();child.stderr.on('data',b=>stderr+=b);
 child.stdout.setEncoding('utf8');
 child.stdout.on('data',b=>{buffer+=b;for(;;){const i=buffer.indexOf('\n');if(i<0)break;const v=JSON.parse(buffer.slice(0,i));buffer=buffer.slice(i+1);pending.get(v.id)?.(v);pending.delete(v.id);}});
 const ended=new Promise(r=>child.once('close',code=>r({code,stderr})));
 return {async rpc(method,params={}){const id=++seq;const result=new Promise((r,j)=>{const timer=setTimeout(()=>j(new Error('synthetic_mode_rpc_timeout')),10000);pending.set(id,v=>{clearTimeout(timer);r(v);});});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');return result;},async call(name,args={},identity=caller){return this.rpc('tools/call',{name,arguments:args,_meta:{botmuxTrustedCaller:identity}});},async close(){child.stdin.end();const exit=await ended;assert.equal(exit.code,0);for(const marker of [row,'PRIVATE_DB_ERROR','PRIVATE_DYNAMIC_ALIAS'])assert(!exit.stderr.includes(marker));}};
}
const payload=r=>JSON.parse(r.result.content[0].text);
async function checkSiblingCandidate(p, identity=caller){
 try{
  metadataResponse=siblings;
  const selected=payload(await p.call('search_metadata_snapshot',{query:'example',limit:1},identity));
  assert.equal(selected.candidate_table_count,1);assert.equal(selected.requires_confirmation,false);
  assert.equal(selected.candidate_tables.length,2);assert.equal(selected.selection_status,'candidates_only');
  metadataResponse={...siblings,candidate_definition_conflict:true};
  const conflict=payload(await p.call('search_metadata_snapshot',{query:'example',limit:1},identity));
  assert.equal(conflict.candidate_definition_conflict,true);assert.equal(conflict.requires_confirmation,true);
 }finally{metadataResponse=metadata;}
}
try{
 for(const mode of [undefined,'single']){
  const p=start(mode);const names=(await p.rpc('tools/list')).result.tools.map(t=>t.name);
  assert(names.includes('run_query_for_user'));assert(!names.includes('deliver_query_result_for_user'));assert(!names.includes('continue_query_result_for_user'));assert(!names.includes('get_query_delivery_status_for_user'));assert(!names.includes('inspect_registered_resources_for_user'));
  assert(!names.includes('run_ck_permission_metadata_for_user'));
  assert((await p.call('run_ck_permission_metadata_for_user',{sql:'SELECT name FROM system.users',query_plan_id:'qplan_modes'})).error.message.includes('unknown_tool'));
  assert.equal(payload(await p.call('data_mcp_identity_probe')).modelMode,'single');
  assertMetadata(payload(await p.call('search_metadata_snapshot',{query:'example',limit:1})));
  await checkSiblingCandidate(p);
  const upstreamDenied=payload(await p.call('validate_sql_for_user',{sql:'SELECT refused'}));
  assert.equal(upstreamDenied.error_code,'data_mcp_service_error');assert.equal(upstreamDenied.detail.upstream_detail_redacted,true);
  assert.equal(upstreamDenied.detail.audit_context.sender_type,'user');
  assert(!JSON.stringify(upstreamDenied).includes('trusted_human_or_schedule_required'));assert(!JSON.stringify(upstreamDenied).includes('PRIVATE_UPSTREAM_DETAIL'));
  const botDenied=payload(await p.call('validate_sql_for_user',{sql:'SELECT refused'},{...caller,senderType:'bot'}));
  assert.equal(botDenied.detail.permission_scope,'user_identity');assert(!JSON.stringify(botDenied).includes('PRIVATE_UPSTREAM_DETAIL'));
  const sql='SELECT synthetic_value FROM synthetic.events';assert.equal(payload(await p.call('validate_sql_for_user',{sql})).status,'success');
  const before=runs;assert(JSON.stringify(await p.call('run_query_for_user',{sql,query_plan_id:'qplan_modes'})).includes(row));assert.equal(runs,before+1);assert.equal(models,0);
  assert.equal(requests.at(-1).request_user_union_id,caller.requestUserUnionId);assert.equal(requests.at(-1).sql,sql);
  const beforeHidden=runs;for(const tool of ['deliver_query_result_for_user','continue_query_result_for_user'])assert((await p.call(tool,{sql,query_plan_id:'qplan_modes'})).error.message.includes('unknown_tool'));
  assert(JSON.stringify(await p.call('get_query_delivery_status_for_user')).includes('invalid_delivery_status_request'));
  assert.equal(runs,beforeHidden);
  const beforeUntrusted=runs;const denied=await p.call('run_query_for_user',{sql,query_plan_id:'qplan_modes'},{});assert(!JSON.stringify(denied).includes(row));assert.equal(runs,beforeUntrusted);
  await p.close();
 }
 for(const mode of [undefined,'single']){
  runResult={status:'success',rows:[{synthetic_value:'PRIVATE_LARGE_CANARY'+ '中'.repeat(100000)}],row_count:1,truncated:false};
  const limited=start(mode);
  const refused=await limited.call('run_query_for_user',{sql:'SELECT synthetic_value',query_plan_id:'qplan_modes'});
  const failure=payload(refused);
  assert.equal(failure.status,'error');assert.equal(failure.error_code,'single_model_result_too_large');
  assert.deepEqual(failure.rows,[]);assert.equal(failure.row_count,0);assert.equal(failure.truncated,true);
  assert(!JSON.stringify(refused).includes('PRIVATE_LARGE_CANARY'));assert(!JSON.stringify(refused).includes('中'.repeat(10)));
  await limited.close();
 }
 runResult={status:'success',rows:[{synthetic_value:'多字节"\\\n'}],row_count:1,truncated:false};
 const exactBytes=Buffer.byteLength(JSON.stringify(runResult,null,2),'utf8');
 for(const [limit,accepted] of [[exactBytes,true],[exactBytes-1,false],[exactBytes+1,true]]){
  const bounded=start('single',{DATA_MCP_SINGLE_RESULT_MAX_BYTES:String(limit)});
  const output=payload(await bounded.call('run_query_for_user',{sql:'SELECT synthetic_value',query_plan_id:'qplan_modes'}));
  if(accepted)assert.deepEqual(output,runResult);else assert.equal(output.error_code,'single_model_result_too_large');
  await bounded.close();
 }
 for(const limit of ['0','-1','NaN','1.5','9007199254740992']){
  const invalidLimit=start('single',{DATA_MCP_SINGLE_RESULT_MAX_BYTES:limit});const before=runs;
  assert.equal(payload(await invalidLimit.call('run_query_for_user',{sql:'SELECT synthetic_value',query_plan_id:'qplan_modes'})).error_code,'single_model_result_byte_limit_invalid');
  assert.equal(runs,before);await invalidLimit.close();
 }
 runResult={status:'success',rows:[{synthetic_value:'中'.repeat(100000)}],row_count:1,truncated:false};
 const enlarged=start('single',{DATA_MCP_SINGLE_RESULT_MAX_BYTES:'400000'});
 assert.deepEqual(payload(await enlarged.call('run_query_for_user',{sql:'SELECT synthetic_value',query_plan_id:'qplan_modes'})),runResult);await enlarged.close();
 runResult=undefined;
 const p=start('dual');const listed=(await p.rpc('tools/list')).result.tools;const names=listed.map(t=>t.name);
 assert.equal(listed.find(t=>t.name==='deliver_query_result_for_user').inputSchema.properties.result_requirements.properties.expected_row_count_column.description,OUTPUT_ROW_COUNT_GUIDANCE,'the advertised schema must carry completeness guidance');assert(!names.includes('run_query_for_user'));assert(names.includes('export_query_to_excel_file'));assert(names.includes('validate_sql_for_user'));assert(names.includes('deliver_query_result_for_user'));assert(names.includes('continue_query_result_for_user'));assert(names.includes('inspect_registered_resources_for_user'));
 assert.equal(payload(await p.call('data_mcp_identity_probe')).modelMode,'dual');
 assertMetadata(payload(await p.call('search_metadata_snapshot',{query:'example',limit:1})));
 await checkSiblingCandidate(p);
 const before=runs;const denied=await p.call('run_query_for_user',{sql:'SELECT synthetic_value FROM synthetic.events',query_plan_id:'qplan_modes'});assert(JSON.stringify(denied).includes('isolated_delivery_required'));assert.equal(runs,before);assert(!JSON.stringify(denied).includes(row));
 assert.equal(payload(await p.call('inspect_registered_resources_for_user')).error_code,'resource_inspection_channel_unavailable');assert.equal(payload(await p.call('inspect_registered_resources_for_user',{base_id:'foreign'})).error_code,'invalid_resource_inspection_request');assert.equal(runs,before);assert.equal(models,0);await p.close();
 const capable={...caller,hostCapabilities:['result_delivery_receipt_only_v1']};
 const mixed=start('dual');
 assertMetadata(payload(await mixed.call('search_metadata_snapshot',{query:'example',limit:1},capable)));
 await checkSiblingCandidate(mixed,capable);
 const [protectedValidation,legacyValidation]=await Promise.all([
  mixed.call('validate_sql_for_user',{sql:'SELECT synthetic_value FROM synthetic.events'},capable),
  mixed.call('validate_sql_for_user',{sql:'SELECT synthetic_value FROM synthetic.events'}),
 ]);
 assert.deepEqual(payload(protectedValidation),{status:'success',query_plan_id:'qplan_modes'});
 assert.deepEqual(payload(legacyValidation).columns,['PRIVATE_DYNAMIC_ALIAS']);
 assert.deepEqual(requests.at(-2),requests.at(-1));
 await mixed.call('validate_sql_for_user',{sql:'SELECT synthetic_value FROM synthetic.events',receipt_only:false},capable);
 assert.equal(Object.hasOwn(requests.at(-1),'receipt_only'),false);
 await mixed.call('validate_sql_for_user',{sql:'SELECT synthetic_value FROM synthetic.events',receipt_only:true});
 assert.equal(Object.hasOwn(requests.at(-1),'receipt_only'),false);
 assert.equal(payload(legacyValidation).normalized_sql,'SELECT synthetic_value FROM synthetic.events');
 assert.deepEqual(payload(await mixed.call('validate_sql_for_user',{sql:'SELECT private_failure'},capable)),{status:'validation_error'});
 assert.deepEqual(payload(await mixed.call('validate_sql_for_user',{sql:'SELECT refused'},capable)),{status:'validation_error'});
 const genericCaller={...capable,hostCapabilities:[...capable.hostCapabilities,'protected_status_projection_v1']};
 const oldProjectionCaller={...capable,hostCapabilities:[...capable.hostCapabilities,'validation_sql_identifiers_v1']};
 const diagnosticArgs={sql:'SELECT synthetic_missing'};
 // Both contracts must coexist inside the same live server, even when calls overlap.
 const diagnostics=await Promise.all([
  mixed.call('validate_sql_for_user',diagnosticArgs,genericCaller),
  mixed.call('validate_sql_for_user',diagnosticArgs,oldProjectionCaller),
  mixed.call('validate_sql_for_user',{...diagnosticArgs,hostCapabilities:genericCaller.hostCapabilities},capable),
  mixed.call('validate_sql_for_user',diagnosticArgs,{...genericCaller,hostCapabilities:[...genericCaller.hostCapabilities,'validation_sql_identifiers_v1']}),
 ]);
 assert.deepEqual(payload(diagnostics[0]),{status:'validation_error',issue_codes:['sql_error'],
  engine_error_name:'UNKNOWN_IDENTIFIER',engine_error_code:47,sql_identifiers:['synthetic_missing'],
  retryable:false,masked_message:'SQL expression is invalid'});
 assert.deepEqual(payload(diagnostics[1]),{status:'validation_error',issue_codes:['sql_error'],
  ck_error_name:'UNKNOWN_IDENTIFIER',ck_error_code:47,sql_identifiers:['synthetic_missing'],retryable:false,
  masked_message:'Unknown identifier [redacted]'});
 const {sql_identifiers:discardedIdentifiers,...legacyDiagnostic}=payload(diagnostics[1]);
 assert.deepEqual(payload(diagnostics[2]),legacyDiagnostic,'model tool arguments cannot select host projection');
 assert.deepEqual(payload(diagnostics[3]),{status:'validation_error'});
 for(const diagnostic of diagnostics)assert(!JSON.stringify(diagnostic).includes(row));
 assert.deepEqual(payload(await mixed.call('validate_sql_for_user',diagnosticArgs,oldProjectionCaller)),payload(diagnostics[1]));
 assert.deepEqual(payload(await mixed.call('validate_sql_for_user',{sql:'SELECT synthetic_value FROM synthetic.events'},genericCaller)),
  {status:'success',query_plan_id:'qplan_modes'});
 for(const tool of ['continue_query_result_for_user','get_query_delivery_status_for_user','inspect_registered_resources_for_user','run_query_for_user']){
  const reply=await mixed.call(tool,{},capable);
  assert.deepEqual(payload(reply),{status:'submitted'});
  if(tool==='continue_query_result_for_user')assert.equal(reply.result._meta.botmuxHostDelivery.readPolicy,'receipt-only');
 }
 await mixed.close();
 const legacy=start('dual',{DATA_MCP_RESULT_DELIVERY_READ_POLICY:'legacy'});
 assert.deepEqual(payload(await legacy.call('validate_sql_for_user',{sql:'SELECT synthetic_value FROM synthetic.events'},capable)).columns,['PRIVATE_DYNAMIC_ALIAS']);
 assert.deepEqual(payload(await legacy.call('validate_sql_for_user',{sql:'SELECT synthetic_value FROM synthetic.events'},genericCaller)).columns,['PRIVATE_DYNAMIC_ALIAS']);
 assert.equal(Object.hasOwn(requests.at(-1),'receipt_only'),false);
 await legacy.close();
 const singleProtected=start('single',{DATA_MCP_RESULT_DELIVERY_READ_POLICY:'receipt-only'});
 assert.deepEqual(payload(await singleProtected.call('validate_sql_for_user',{sql:'SELECT synthetic_value FROM synthetic.events'},capable)).columns,['PRIVATE_DYNAMIC_ALIAS']);
 assert.deepEqual(payload(await singleProtected.call('validate_sql_for_user',{sql:'SELECT synthetic_value FROM synthetic.events'},genericCaller)).columns,['PRIVATE_DYNAMIC_ALIAS']);
 assert.equal(Object.hasOwn(requests.at(-1),'receipt_only'),false);
 await singleProtected.close();
 const required=start('dual',{DATA_MCP_RESULT_DELIVERY_READ_POLICY:'receipt-only'});
 assertMetadata(payload(await required.call('search_metadata_snapshot',{query:'example',limit:1})));
 const protectedNames=(await required.rpc('tools/list')).result.tools.map(t=>t.name);
 const policy=JSON.parse(readFileSync(join(pluginRoot,'dist/mcp/protected-result-tools.example.json'),'utf8'))['data-mcp'];
 assert.deepEqual(Object.keys(policy.tools).sort(),[...protectedNames,'run_query_for_user'].sort(),
  'administrator template covers every protected tool and the hidden legacy query entry');
 assert.equal(policy.replaceHostDefaults,undefined,'adding the template must preserve host compatibility defaults');
 for(const flag of ['hostStatusVisible','resourceOpaque','cardTitleOnly'])assert.equal(policy[flag],true);
 for(const name of ['run_query_for_user','export_query_to_excel_file','deliver_query_result_for_user','continue_query_result_for_user']){
  assert.equal(policy.tools[name],'delivery');
 }
 assert.deepEqual(policy.tools.get_query_delivery_status_for_user,{mode:'host-status',hostStatusVisible:true});
 assert.deepEqual(policy.tools.inspect_registered_resources_for_user,{mode:'host-status',hostStatusVisible:false});
 assert.equal(policy.tools.validate_sql_for_user.mode,'projected-status');
 for(const name of ['data_mcp_identity_probe','data_mcp_query_plan','refresh_metadata_snapshot','search_metadata_snapshot',
  'search_dlc_tables_for_user','audit_ck_default_role_baseline','inspect_ck_resources_by_subject',
  'inspect_ck_subjects_by_table','run_ck_permission_metadata_for_user'])assert.equal(policy.tools[name],'metadata');

 assert(!protectedNames.includes('run_query_for_user'));assert(protectedNames.includes('deliver_query_result_for_user'));
 assert(protectedNames.includes('run_ck_permission_metadata_for_user'));
 assert.deepEqual(payload(await required.call('validate_sql_for_user',{sql:'SELECT synthetic_value FROM synthetic.events'})),{status:'success',query_plan_id:'qplan_modes'});
 const admissionSql={sql:'SELECT synthetic_value FROM synthetic.events',query_plan_id:'qplan_modes'};
 const beforeAdmission=requests.length;
 for(const name of ['deliver_query_result_for_user','continue_query_result_for_user','get_query_delivery_status_for_user']){
  const args=name==='deliver_query_result_for_user'?admissionSql:{};
  assert.deepEqual(payload(await required.call(name,args,{...capable,senderType:'bot'})),
   {status:'failed',error_code:'trusted_human_or_schedule_required'});
 }
 assert.equal(requests.length,beforeAdmission);
 const permissionTool='run_ck_permission_metadata_for_user';
 const permissionArgs={sql:'SELECT name FROM system.users',query_plan_id:'qplan_modes'};
 permissionResponse={status:'success',datasource:'tchouse-c',permission_metadata_table:'system.users',
  rows:[{name:'synthetic_reader'}],columns:[{name:'name',type:'String'}],row_count:1};
 assert.deepEqual(payload(await required.call(permissionTool,{...permissionArgs,request_user_union_id:'on_spoofed'})),permissionResponse);
 assert.equal(requests.at(-1).request_user_union_id,caller.requestUserUnionId);
 assert.equal(requests.at(-1).query_plan_id,permissionArgs.query_plan_id);
 assert.equal(requests.at(-1).datasource,'tchouse-c');
 const configuredPermission={status:'success',datasource:'tchouse-c',permission_metadata_kind:'configured_mapping',
  permission_metadata_table:'sample_directory.sample_links',columns:[{name:'mapped_label',type:'String'}],
  rows:[{mapped_label:'synthetic_label'}],row_count:1};
 permissionResponse=configuredPermission;
 assert.deepEqual(payload(await required.call(permissionTool,{...permissionArgs,permission_metadata_kind:'configured_mapping'})),configuredPermission);
 assert(!Object.hasOwn(requests.at(-1),'permission_metadata_kind'),'model arguments cannot mint a service marker');
 for (const malformed of [
  {...configuredPermission,permission_metadata_kind:undefined},
  {...configuredPermission,permission_metadata_kind:'unknown_mapping'},
  {...configuredPermission,permission_metadata_table:'sample_directory.sample_links\n'},
  {...configuredPermission,debug:'SYNTHETIC_UNAPPROVED'},
  {...configuredPermission,row_count:2},
 ]) {
  permissionResponse=malformed;
  assert.equal(payload(await required.call(permissionTool,permissionArgs)).error_code,'permission_metadata_receipt_invalid');
 }
 permissionResponse=configuredPermission;
 const beforePermissionDenied=requests.length;
 assert.equal(payload(await required.call(permissionTool,permissionArgs,{...caller,senderType:'bot'})).error_code,'trusted_human_or_schedule_required');
 assert.equal(requests.length,beforePermissionDenied);
 // The plugin delegates the SQL to the dedicated endpoint and only accepts a
 // success carrying its metadata marker; it does not classify SQL here.
 permissionResponse={status:'success',rows:[{synthetic_value:row}]};
 assert.equal(payload(await required.call(permissionTool,permissionArgs)).error_code,'permission_metadata_receipt_invalid');
 permissionResponse={status:'validation_error',error_code:'isolated_delivery_required',rows:[{synthetic_value:row}]};
 const rejected=await required.call(permissionTool,{...permissionArgs,sql:'SELECT synthetic_value FROM synthetic.events'});
 assert.equal(payload(rejected).error_code,'isolated_delivery_required');
 assert(!JSON.stringify(rejected).includes(row));assert.equal(requests.at(-1).sql,'SELECT synthetic_value FROM synthetic.events');
 assert.deepEqual(payload(await required.call('inspect_ck_resources_by_subject',{target_accounts:['synthetic_reader']})),accessAuditResponse);
 const schedule={...caller,callerSource:'schedule_creator',senderType:'bot',taskId:'synthetic_task',turnId:'schedule:synthetic_task:synthetic_turn'};
 assert.deepEqual(payload(await required.call('audit_ck_default_role_baseline',{},schedule)),baselineResponse);
 const previousLookup=lookupResponse;
 lookupResponse=accessAuditResponse;
 try {
  const result=payload(await required.call('inspect_ck_subjects_by_table',{target_tables:['synthetic_db.synthetic_a']}));
  assert.deepEqual(result,accessAuditResponse);
  lookupResponse={...accessAuditResponse,rows:[{synthetic_value:row}]};
  const invalidAudit=await required.call('inspect_ck_subjects_by_table',{target_tables:['synthetic_db.synthetic_a']});
  assert.equal(payload(invalidAudit).error_code,'access_audit_receipt_invalid');
  assert(!JSON.stringify(invalidAudit).includes(row));
  lookupResponse={...accessAuditResponse,results:[{...auditRecord,credential:row}]};
  assert.equal(payload(await required.call('inspect_ck_subjects_by_table',{target_tables:['synthetic_db.synthetic_a']})).error_code,'access_audit_receipt_invalid');
  lookupResponse=structuredAuditError;
  assert.deepEqual(payload(await required.call('inspect_ck_subjects_by_table',{target_tables:['synthetic_db.synthetic_a']})),structuredAuditError);
  for (const patch of [
   {execution_identity:'fallback'}, {scope:'cluster'}, {raw_error:row},
   {node_errors:[{...structuredAuditError.node_errors[0],upstream:row}]},
   {node_results:{single_endpoint:[{...auditRecord,sql:row}]}},
  ]) {
   lookupResponse={...structuredAuditError,...patch};
   const masked=payload(await required.call('inspect_ck_subjects_by_table',{target_tables:['synthetic_db.synthetic_a']}));
   assert.equal(masked.status,'error');
   assert(!Object.hasOwn(masked,'audit_id') && !Object.hasOwn(masked,'node_errors'));
   assert(!JSON.stringify(masked).includes(row));
  }
 } finally { lookupResponse=previousLookup; }
 await required.close();
 const lookup=start('dual',{DATA_MCP_ENABLED_DATASOURCES:'tchouse-c,dlc'});
 const beforeLookupRuns=runs,beforeLookupModels=models;
 for(const [name,args] of [
  ['search_dlc_tables_for_user',{query:'synthetic',limit:1}],
  ['inspect_ck_subjects_by_table',{target_tables:['synthetic.events']}],
 ]){
  for(const [code,message] of [['unsupported_datasource','Data source is not enabled'],['permission_denied','Query permission denied'],['synthetic_future_error','Data request failed'],['export_receipt_mismatch','Data request failed'],['SYNTHETIC_PRIVATE_CODE','Data request failed']]){
   lookupResponse={status:'error',error_code:code,message:'SYNTHETIC_PRIVATE_LOOKUP'};lookupStatus=200;
   const receipt=payload(await lookup.call(name,args,capable));
   assert.deepEqual(receipt,{status:'error',error_code:code==='SYNTHETIC_PRIVATE_CODE'?'request_failed':code,message});
   assert(!JSON.stringify(receipt).includes('SYNTHETIC_PRIVATE'));
   assert.equal(requests.at(-1).request_user_union_id,caller.requestUserUnionId);
  }
  lookupStatus=503;
  const code=name==='search_dlc_tables_for_user'?'metadata_snapshot_service_error':'access_audit_service_error';
  assert.deepEqual(payload(await lookup.call(name,args,capable)),{status:'error',error_code:code,message:'Data service request failed'});
 }
 assert.equal(runs,beforeLookupRuns);assert.equal(models,beforeLookupModels);await lookup.close();
 const invalid=start('invalid');const invalidReply=await invalid.call('data_mcp_identity_probe');assert(JSON.stringify(invalidReply).includes('data_mcp_model_mode_invalid'));await invalid.close();
 console.log('mode routing validation passed: default/explicit single, opt-in dual, tool registration, raw-result isolation, trusted identity and invalid mode; model processing not exercised');
}finally{for(const c of children)c.kill();service.closeAllConnections();await new Promise(r=>service.close(r));rmSync(root,{recursive:true,force:true});}
