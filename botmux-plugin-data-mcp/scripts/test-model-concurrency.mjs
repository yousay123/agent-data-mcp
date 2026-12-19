import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireModelSlot } from '../src/result-agent/model-concurrency.js';
import { handleClaudeInference } from '../src/result-agent/claude-provider.js';
import { createNativeTiming } from '../src/result-agent/native-timing.js';
import { ResultStore } from '../src/mcp/result-store.js';
assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
const root=mkdtempSync(join(tmpdir(),'model-concurrency-'));
const concurrencyModule=new URL('../src/result-agent/model-concurrency.js',import.meta.url).href;
const runtimeModule=new URL('../src/result-agent/runtime.js',import.meta.url).href;
const python=process.env.DATA_MCP_TEST_PYTHON||'python3';
const configuration=(limit,extra={})=>({value:key=>key==='DATA_MCP_RESULT_MODEL_MAX_CONCURRENCY'?limit:key==='DATA_MCP_RESULT_CLI_PYTHON'?python:extra[key]});
let active=0,peak=0,calls=0,delay=160;const perId=new Map();
const upstream=createServer(async(req,res)=>{
 let raw='';for await(const chunk of req)raw+=chunk;
 calls++;active++;peak=Math.max(peak,active);let ended=false;
 const end=()=>{if(!ended){ended=true;active--;}};res.once('finish',end);res.once('close',end);
 const body=JSON.parse(raw);const id=body.messages?.[0]?.content||'Synthetic';perId.set(id,(perId.get(id)||0)+1);
 setTimeout(()=>{
  if(id==='Synthetic retry'&&perId.get(id)===1){res.writeHead(503);res.end('{}');return;}
  if(req.url==='/claude'){
   res.writeHead(200,{'content-type':'text/event-stream'});
   res.end('data: '+JSON.stringify({choices:[{index:0,delta:{content:'Synthetic'},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  }else{res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'Synthetic'}}]}));}
 },delay);
});
await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));const url='http://127.0.0.1:'+upstream.address().port;
const program=`
import {acquireModelSlot} from ${JSON.stringify(concurrencyModule)};
import {postModelAttempt} from ${JSON.stringify(runtimeModule)};
const p=JSON.parse(process.argv[1]);const audit={};
const runtimeConfig={value:k=>k==='DATA_MCP_RESULT_MODEL_MAX_CONCURRENCY'?p.limit:k==='DATA_MCP_RESULT_CLI_PYTHON'?p.python:undefined};
if(p.hold){await acquireModelSlot({runtimeConfig,pluginHome:p.home,deadlineMs:Date.now()+15000,audit});console.log(JSON.stringify({ready:true}));await new Promise(()=>{});}
else{const traces=[];for(let i=0;i<(p.retry?2:1);i++){try{const v=await postModelAttempt({pluginHome:p.home,endpoint:new URL(p.url),requestTimeoutMs:10000,deadlineMs:p.deadline},JSON.stringify({messages:[{role:'user',content:p.retry?'Synthetic retry':'Synthetic'}]}),runtimeConfig);traces.push(v.trace);}catch(e){traces.push({error:e.message,...e.modelTrace});if(!p.retry)break;}}console.log(JSON.stringify({traces}));}
`;
const children=new Set();
function worker(p){
 const child=spawn(process.execPath,['--input-type=module','-e',program,JSON.stringify({url,python,deadline:Date.now()+15000,...p})],{stdio:['ignore','pipe','pipe']});children.add(child);
 let out='',err='',readyResolve;const ready=new Promise(r=>readyResolve=r);
 child.stdout.on('data',b=>{out+=b;for(const line of out.split('\n').filter(Boolean)){try{const row=JSON.parse(line);if(row.ready)readyResolve(row);}catch{}}});child.stderr.on('data',b=>err+=b);
 const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>{children.delete(child);if(signal)return resolve({signal});if(code!==0)return reject(new Error(err));resolve(JSON.parse(out.trim()));});});
 return {child,ready,done};
}
let bridge;
try{
 // Separate Node processes contend for the same OS locks while making real HTTP calls.
 peak=0;const pool=join(root,'pool');const limited=await Promise.all(Array.from({length:7},()=>worker({home:pool,limit:'2'}).done));
 assert.equal(peak,2,'multiple processes must never exceed the shared limit');
 assert(limited.every(v=>v.traces[0].httpStatus===200));assert(limited.some(v=>v.traces[0].queueWaitMs>=delay));
 // Disabled: no helper/files, even if the configured Python path is invalid.
 peak=0;delay=300;const off=join(root,'disabled');const unlimited=await Promise.all(Array.from({length:5},()=>worker({home:off,python:'/synthetic/python/does-not-exist'}).done));
 assert(peak>2,'without configuration the existing parallel execution stays unrestricted');assert(!existsSync(off));
 for(const v of unlimited){assert(!Object.hasOwn(v.traces[0],'queueWaitMs'));assert.equal(v.traces[0].httpStatus,200);}
 delay=100;
 // Caller SIGKILL closes its helper pipe; the OS lock becomes available again.
 const crashHome=join(root,'crash');const holder=worker({home:crashHome,limit:'1',hold:true});await holder.ready;holder.child.kill('SIGKILL');await holder.done;
 const recovered=await worker({home:crashHome,limit:'1',deadline:Date.now()+4000}).done;assert.equal(recovered.traces[0].httpStatus,200);
 const audit={};const lease=await acquireModelSlot({runtimeConfig:configuration('1'),pluginHome:pool,deadlineMs:Date.now()+5000,audit});
 const before=calls;const expired=await worker({home:pool,limit:'1',deadline:Date.now()+180}).done;
 assert.equal(expired.traces[0].error,'result_agent_timeout');assert.equal(calls,before,'queued expiry must not dispatch inference');
 const timeoutAudit={};
 await assert.rejects(acquireModelSlot({runtimeConfig:configuration('1'),pluginHome:pool,deadlineMs:Date.now()+250,audit:timeoutAudit}),{message:'result_agent_timeout'});
 assert(Number.isSafeInteger(timeoutAudit.queueWaitMs));
 const control=new AbortController(),cancelAudit={};
 const waiting=acquireModelSlot({runtimeConfig:configuration('1'),pluginHome:pool,deadlineMs:Date.now()+5000,signal:control.signal,audit:cancelAudit});
 setTimeout(()=>control.abort(),100);
 await assert.rejects(waiting,{message:'result_agent_cli_stopped'});lease.release();
 const retry=await worker({home:pool,limit:'1',retry:true}).done;
 assert.equal(retry.traces.length,2);assert.equal(retry.traces[0].error,'result_agent_http_503');assert.equal(retry.traces[1].httpStatus,200);
 assert(retry.traces.every(trace=>Number.isSafeInteger(trace.queueWaitMs)),'each request retry reacquires a permit and records its own wait');
 // Capacity protection fails open for filesystem/helper/configuration faults.
 const bad=join(root,'not-a-directory');writeFileSync(bad,'Synthetic');
 for(const fault of [{home:bad,limit:'1'},{home:pool,limit:'1',python:'/synthetic/python/does-not-exist'},{home:pool,limit:'invalid'}]){
  const v=await worker(fault).done;assert.equal(v.traces[0].httpStatus,200);assert.equal(v.traces[0].queueBypassCount,1);
 }
 // Claude's streaming path shares the same slots with independent chat workers.
 const shared=join(root,'mixed'),audits=[],requests=new Set(),finishers=new Set();peak=0;delay=180;
 bridge=createServer(async(req,res)=>{
  req.resume();await new Promise(r=>req.on('end',r));const trace={};audits.push(trace);
  try{await handleClaudeInference({model:'synthetic',stream:true,max_tokens:64,messages:[{role:'user',content:'Synthetic'}]},res,{
   config:{model:'synthetic',endpoint:new URL(url+'/claude'),deadlineMs:Date.now()+10000,requestTimeoutMs:5000},pluginHome:shared,
   runtimeConfig:configuration('2'),check(){},audit:trace,timing:createNativeTiming(),requests,finishers,
   fail:error=>{throw error;},
  });}catch{res.destroy();}
 });await new Promise(r=>bridge.listen(0,'127.0.0.1',r));
 await Promise.all([...[1,2,3].map(()=>fetch('http://127.0.0.1:'+bridge.address().port,{method:'POST',body:'{}'}).then(r=>r.text())),...[1,2,3].map(()=>worker({home:shared,limit:'2'}).done)]);
 assert.equal(peak,2,'Claude and chunk/chat requests must share one machine-local pool');assert(audits.every(a=>Number.isSafeInteger(a.queueWaitMs)));
 const store=new ResultStore({pluginHome:root,secret:'S'.repeat(32)}),identity={appId:'cli_synthetic',unionId:'on_synthetic',sessionId:'synthetic'};
 store.audit(identity,'synthetic-turn','',null,'result_agent_succeeded',Date.now(),{queueWaitMs:retry.traces[0].queueWaitMs,queueBypassCount:1,private:'SYNTHETIC_PRIVATE_QUEUE_PATH'});
 const row=JSON.parse(readFileSync(store.auditPath,'utf8').trim());assert.equal(row.queue_wait_ms,retry.traces[0].queueWaitMs);assert.equal(row.queue_bypass_count,1);assert(!JSON.stringify(row).includes('SYNTHETIC_PRIVATE_QUEUE_PATH'));
 console.log('model slots: real multiprocess request cap/release, SIGKILL recovery, queued timeout, per-request retry, disabled no-op, fail-open audit and mixed Claude/chat streaming passed');
}finally{
 for(const child of children)child.kill('SIGKILL');
 for(const server of [bridge,upstream].filter(Boolean)){server.closeAllConnections();await new Promise(r=>server.close(r));}
 rmSync(root,{recursive:true,force:true});
}
