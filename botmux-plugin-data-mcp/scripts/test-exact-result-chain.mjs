// Transport/precision regression using the real Python query service and native
// worker handoff, with fake database HTTP, CLI/provider and message delivery.
// It does not certify arbitrary model-authored calculations or workbook rendering.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {installFakeBotmux} from './test-botmux-fixture.mjs';
import {installFakeNativeCli} from './test-native-fixture.mjs';
const plugin=dirname(dirname(fileURLToPath(import.meta.url))),repo=resolve(plugin,'..');
const python=process.env.DATA_MCP_TEST_PYTHON;
assert(python,'DATA_MCP_TEST_PYTHON is required');
assert.equal(process.env.BOTMUX_FENCED_RUN,'1','run the precision chain through the host fence');
const fixture=spawnSync(python,[join(plugin,'scripts/exact-query-result-fixture.py')],{
 cwd:repo,env:{...process.env,PYTHONPATH:join(repo,'src')},encoding:'utf8',timeout:15000,maxBuffer:8*1024*1024,
});
assert.equal(fixture.status,0,fixture.stderr);
const query=JSON.parse(fixture.stdout);
assert.equal(query.rows[0].amount,'9007199254740993.00');
assert.equal(query.rows[0].event_id,'18446744073709551615');
const root=mkdtempSync(join(tmpdir(),'exact-native-chain-')),home=join(root,'plugin'),log=join(root,'delivery.jsonl');
const servers=[];let child,receivedRows,queryCalls=0;
const listen=async handler=>{const s=createServer(handler);servers.push(s);await new Promise(r=>s.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+s.address().port;};
const json=(res,v)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(v));};
try{
 const service=await listen((req,res)=>{req.resume();req.on('end',()=>{queryCalls++;json(res,query);});});
 const provider=await listen((req,res)=>{let text='';req.on('data',b=>text+=b);req.on('end',()=>{
  const body=JSON.parse(text);
  if(req.url==='/tokenize'){json(res,{count:100,max_model_len:262144});return;}
  receivedRows=body.rows;
  json(res,{markdown:'Synthetic precision transport complete.',fileContents:{document:JSON.stringify(body.rows)}});
 });});
 const envFile=join(root,'host.env');
 writeFileSync(envFile,[
  'DATA_MCP_RESULT_MODEL_ENDPOINT='+provider+'/v1/chat/completions',
  'DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT='+provider+'/tokenize',
  'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1',
  'DATA_MCP_RESULT_MODEL=synthetic-precision',
  'DATA_MCP_RESULT_BINDING_HMAC_KEY=0123456789abcdef0123456789abcdef',
  'DATA_MCP_RESULT_CLI_BIN='+installFakeNativeCli(root,provider+'/model'),
 ].join('\n')+'\n',{mode:0o600});
 const fake=installFakeBotmux(root);
 child=spawn(process.execPath,[join(plugin,'src/mcp/server.js')],{cwd:plugin,env:fake.env({
  BOTMUX_SESSION_ID:'session_exact_chain',BOTMUX_PLUGIN_HOME:home,
  DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_RUN_QUERY_ENDPOINT:service+'/run',
  DATA_MCP_ENV_FILE:envFile,FAKE_BOTMUX_LOG:log,FAKE_BOTMUX_CAPTURE_FILES:'1',
 }),stdio:['pipe','pipe','pipe']});
 let stderr='';child.stderr.on('data',b=>stderr+=b);
 const reply=new Promise((yes,no)=>{let text='';child.stdout.on('data',b=>{text+=b;if(text.includes('\n')){try{yes(JSON.parse(text.slice(0,text.indexOf('\n'))));}catch(e){no(e);}}});child.once('error',no);child.once('close',code=>{if(code)no(new Error('precision_mcp_failed:'+stderr));});});
 child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'deliver_query_result_for_user',arguments:{
  sql:'SELECT exact values',datasource:'tchouse-c',query_plan_id:'exact-plan',question:'Transport synthetic exact values.',requested_outputs:['analysis','document'],
 },_meta:{botmuxTrustedCaller:{requestUserOpenId:'ou_test',requestUserUnionId:'on_example_user',requestLarkAppId:'cli_synthetic',senderType:'user',turnId:'om_exact_chain',hostCapabilities:['result_delivery_v1']}}}})+'\n');
 const response=await reply,receipt=JSON.parse(response.result.content[0].text);
 assert.equal(receipt.status,'delivered');assert.equal(receipt.attachmentCount,1);assert.equal(queryCalls,1);
 assert.deepEqual(receivedRows,query.rows);
 for(const value of ['9007199254740993.00','18446744073709551615','-3.50'])assert(!JSON.stringify(response).includes(value));
 const records=readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);
 const artifacts=records.flatMap(r=>r.files||[]);assert.equal(artifacts.length,1);
 assert.deepEqual(JSON.parse(Buffer.from(artifacts[0].base64,'base64').toString()),query.rows);
 for(const file of artifacts)assert.equal(existsSync(file.path),false,'staged file must be consumed');
 const ended=new Promise(r=>child.once('close',r));child.stdin.end();assert.equal(await ended,0);child=null;
 console.log('exact ClickHouse-to-isolated-Agent delivery chain passed');
}finally{
 if(child)child.kill('SIGKILL');
 for(const s of servers){s.closeAllConnections();await new Promise(r=>s.close(r));}
 rmSync(root,{recursive:true,force:true});
}
