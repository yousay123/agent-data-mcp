import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {runNativeResultTask,disposeNativeResultTasks} from '../src/result-agent/native-cli.js';
import {claudeTestRuntime} from './claude-test-runtime.mjs';
assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
// Actual Claude CLI and OS sandbox; only upstream responses and host-write ACK are synthetic.
if (process.platform !== 'darwin') { console.log('Claude lifecycle tolerance: macOS sandbox required'); process.exit(0); }
const root=mkdtempSync(join(tmpdir(),'tolerance-adversary-'));
const runtime=claudeTestRuntime();
let mode,count,effects,signal;
const upstream=createServer(async(req,res)=>{
 let body='';for await(const c of req)body+=c;
 const p=JSON.parse(body);count++;
 signal?.();
 if(mode==='bad-args'&&count===1){
  const name=p.tools.find(t=>t.function.name.endsWith('lark_cli')).function.name;
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end('data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:[
   {index:0,id:'valid-sibling',function:{name,arguments:'{"args":["synthetic-write"]}'}},
   {index:1,id:'broken-sibling',function:{name:'Bash',arguments:'{"command":'}},
  ]},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n');return;
 }
 if(mode==='post-write'&&count===1){
  const name=p.tools.find(t=>t.function.name.endsWith('lark_cli')).function.name;
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end('data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:[{index:0,id:'synthetic-write',function:{name,arguments:'{"args":["synthetic-write"]}'}}]},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n');return;
 }
 if(mode==='reset'&&count===1){req.socket.destroy();return;}
 if((['transient','rate-limit'].includes(mode)&&count===1)||['exhausted','post-write','cancel','deadline'].includes(mode)){
  res.writeHead(mode==='rate-limit'?429:503,{'content-type':'application/json','retry-after':'0'});res.end('{"error":{"message":"synthetic unavailable"}}');return;
 }
 res.writeHead(200,{'content-type':'text/event-stream'});
 res.end('data: '+JSON.stringify({choices:[{index:0,delta:{content:'Synthetic complete.'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
});
await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
const realNow=Date.now;
function run(){const id=randomUUID();return{path:join(root,'active-results-v1/native-tasks',id),promise:runNativeResultTask({pluginHome:root,taskId:id,config:{endpoint:new URL(`http://127.0.0.1:${upstream.address().port}/v1/chat/completions`),model:'synthetic-private',maxAttempts:2,deadlineMs:Date.now()+20000},envelope:{manifest:{row_count:1,columns:[{name:'value',type:'String'}]},rows:[{value:'synthetic'}]},outputs:['analysis'],question:'Synthetic task',numericVerification:true,runtimeConfig:{value:k=>runtime[k]},validateNarrative(){},executeHostTool:async()=>{effects++;return {exitCode:0,stdout:'Synthetic write acknowledged',effectsPossible:true};}}).then(value=>({value}),error=>({error}))};}
try{
 let task,out;
 for(mode of ['transient','rate-limit','reset','bad-args']){count=effects=0;signal=undefined;
 task=run();out=await task.promise;
 console.log(JSON.stringify({mode,count,effects,error:out.error?.message,markdown:out.value?.markdown}));
 assert.equal(out.error,undefined);assert.equal(out.value?.markdown,'Synthetic complete.',mode);assert.equal(count,2,mode);assert.equal(effects,0);assert(!existsSync(task.path));
 }
 mode='exhausted';count=effects=0;task=run();out=await task.promise;assert(out.error);assert.equal(count,2);assert(!existsSync(task.path));
 mode='post-write';count=effects=0;task=run();out=await task.promise;
 console.log(JSON.stringify({mode,count,effects,error:out.error?.message}));
 assert.equal(out.error?.message,'result_agent_model_request_failed');assert.equal(count,2);assert.equal(effects,1);assert(!existsSync(task.path));
 mode='cancel';count=effects=0;
 let seen;const first=new Promise(r=>{seen=r});signal=seen;task=run();await first;
 disposeNativeResultTasks();out=await task.promise;await wait(1500);
 console.log(JSON.stringify({mode,count,error:out.error?.message}));assert.equal(count,1);assert.equal(out.error?.message,'result_agent_cli_stopped');assert(!existsSync(task.path));
 mode='deadline';count=effects=0;const started=new Promise(r=>{signal=r});task=run();await started;
 // Advance only the wall clock; the actual CLI's retry subsequently reaches the real gateway.
 Date.now=()=>realNow()+60000;
 out=await task.promise;
 console.log(JSON.stringify({mode,count,error:out.error?.message}));assert.equal(out.error?.message,'result_agent_timeout');assert.equal(count,1);assert(!existsSync(task.path));
}finally{Date.now=realNow;disposeNativeResultTasks();upstream.closeAllConnections();await new Promise(r=>upstream.close(r));rmSync(root,{recursive:true,force:true});}
