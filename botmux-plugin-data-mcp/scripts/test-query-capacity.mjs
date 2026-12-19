import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ResultStore} from '../src/mcp/result-store.js';
import {runIsolatedResultAgent} from '../src/mcp/result-agent-client.js';
import {canonicalContext} from './test-result-context-fixture.mjs';
import {decodeModelRows} from '../src/result-agent/model-input.js';

assert.equal(process.env.BOTMUX_FENCED_RUN,'1');
const root=mkdtempSync(join(tmpdir(),'query-capacity-'));
const secret='synthetic-capacity-secret-01234567890123456789';
const identity={sessionId:'synthetic',unionId:'on_synthetic',appId:'cli_synthetic'};
const store=new ResultStore({pluginHome:root,secret});
const noisy=randomBytes(6*1024*1024).toString('base64');
const record=store.put(identity,{noisy});
assert.equal(store.read(identity).record.payload.noisy,noisy);
const small=new ResultStore({pluginHome:join(root,'small'),secret,config:{maxResultBytes:1024}});
assert.throws(()=>small.put(identity,{noisy}),/result_store_result_too_large/);
const columns=[{name:'value',type:'String'}];
const result={status:'success',datasource:'tchouse-c',query_id:'synthetic',columns,rows:[{value:'SYNTHETIC'}],row_count:1,truncated:false,truncation_uncertain:false,result_context:canonicalContext(columns)};
let modelCalls=0,maps=0,providerBytes=0;
const server=createServer((req,res)=>{let text='';req.setEncoding('utf8');req.on('data',chunk=>text+=chunk);req.on('end',()=>{
 const payload=JSON.parse(text);
 if(req.url==='/tokenize'){res.end(JSON.stringify({count:100,max_model_len:65536}));return;}
 if(req.url==='/map'){
  maps++;const data=JSON.parse(payload.messages.at(-1).content);assert.equal(decodeModelRows(data).length,1);
  res.end(JSON.stringify({choices:[{message:{tool_calls:[{id:'synthetic',function:{name:'record_chunk_facts',arguments:JSON.stringify({chunk_id:data.chunk_id,summary:'Synthetic complete chunk.',facts:[],uncertainties:[]})}}]},finish_reason:'tool_calls'}]}));return;
 }
 modelCalls++;providerBytes=Buffer.byteLength(text);assert(providerBytes>5*1024*1024);
 res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({type:'response.completed'})+'\n\n');
});});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const endpoint=`http://127.0.0.1:${server.address().port}`;
const fake=join(root,'fake-native');
writeFileSync(fake,`#!/usr/bin/env node
const fs=require('fs'),readline=require('readline');
const base=process.argv.find(x=>x.startsWith('model_providers.result_internal.base_url=')).split('=')[1].replaceAll('"','');
readline.createInterface({input:process.stdin}).on('line',async line=>{
 const p=JSON.parse(line);if(p.id!==undefined)process.stdout.write(JSON.stringify({id:p.id,result:p.method==='thread/start'?{thread:{id:'synthetic'}}:p.method==='turn/start'?{turn:{id:'synthetic'}}:{}})+'\\n');
 if(p.method!=='turn/start')return;
 try{
  const text=p.params.input[0].text;
  const original=JSON.parse(fs.readFileSync('input.json','utf8'));if(original.rows.length!==1)throw Error('synthetic_input_incomplete');
  if(text.includes('large request')&&original.rows[0].value.length!==${noisy.length})throw Error('synthetic_large_input_incomplete');
  if(!fs.existsSync('evidence.json')){
   const huge=text.includes('force chunk')?41:6;
   await fetch(base+'/responses',{method:'POST',headers:{authorization:'Bearer '+process.env.RESULT_TASK_KEY,'content-type':'application/json'},body:JSON.stringify({model:'synthetic',stream:true,input:'X'.repeat(huge*1024*1024)})}).then(r=>r.text());
  }
  process.stdout.write(JSON.stringify({method:'item/completed',params:{item:{type:'agentMessage',text:'Synthetic capacity complete.'}}})+'\\n');
  process.stdout.write(JSON.stringify({method:'turn/completed',params:{turn:{status:'completed'}}})+'\\n');
 }catch{process.stdout.write(JSON.stringify({method:'turn/completed',params:{turn:{status:'failed'}}})+'\\n');}
});`,{mode:0o700});
const config={DATA_MCP_RESULT_CLI_BIN:fake,DATA_MCP_RESULT_MODEL_ENDPOINT:endpoint+'/map',DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT:endpoint+'/tokenize',DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS:'127.0.0.1',DATA_MCP_RESULT_MODEL:'synthetic'};
try{
 const largeResult={...result,rows:[{value:noisy}]};
 const output=await runIsolatedResultAgent({result:largeResult,question:'Synthetic large request',requestedOutputs:['analysis'],pluginHome:root,runtimeConfig:{value:key=>config[key]}});
 assert.equal(output.markdown,'Synthetic capacity complete.');assert.equal(modelCalls,1);
 assert.equal(output.audit.resultTransferMode,'gzip_fd');
 const chunked=await runIsolatedResultAgent({result,question:'Synthetic force chunk',requestedOutputs:['analysis'],pluginHome:root,runtimeConfig:{value:key=>config[key]}});
 assert.equal(chunked.audit.executionStrategy,'chunked');assert.equal(chunked.audit.chunkCoveredUnits,1);assert.equal(maps,1);
 assert.equal(modelCalls,1);
 console.log('query capacity: stored result above 5MiB, positive quota failure, real native >5MiB provider request, >40MiB chunk fallback and exact coverage passed');
}finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true});}
