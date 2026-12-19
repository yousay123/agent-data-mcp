import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runNativeResultTask } from '../src/result-agent/native-cli.js';
assert.equal(process.env.BOTMUX_FENCED_RUN,'1');
const root=mkdtempSync(join(tmpdir(),'codex-retry-tolerance-'));
let calls=0,effects=0;
const server=createServer(async(req,res)=>{
 req.resume();await new Promise(resolve=>req.on('end',resolve));calls++;
 if(calls>1){res.writeHead(503,{'content-type':'application/json'});res.end('{"error":{"message":"synthetic unavailable"}}');return;}
 const item={id:'synthetic-call',type:'function_call',call_id:'synthetic-write',name:'lark_cli',arguments:JSON.stringify({args:['synthetic-write']})};
 res.writeHead(200,{'content-type':'text/event-stream'});
 const send=(type,value)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...value})}\n\n`);
 send('response.created',{response:{id:'synthetic-response',object:'response',status:'in_progress',output:[]}});
 send('response.output_item.added',{output_index:0,item:{...item,arguments:''}});
 send('response.function_call_arguments.delta',{item_id:item.id,output_index:0,delta:item.arguments});
 send('response.output_item.done',{output_index:0,item});
 send('response.completed',{response:{id:'synthetic-response',object:'response',status:'completed',output:[item],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}});res.end();
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
try {
 await assert.rejects(runNativeResultTask({pluginHome:root,taskId:randomUUID(),numericVerification:true,
  config:{endpoint:new URL(`http://127.0.0.1:${server.address().port}/model`),model:'synthetic',maxAttempts:2,deadlineMs:Date.now()+20000},
  envelope:{manifest:{columns:['value'],row_count:1},rows:[{value:'synthetic'}]},outputs:['analysis'],question:'Synthetic write then finish.',
  runtimeConfig:{value:key=>key==='DATA_MCP_RESULT_CLI_READONLY_ROOTS'?'["/opt/homebrew"]':undefined},validateNarrative(){},
  executeHostTool:async()=>{effects++;return{exitCode:0,stdout:'Synthetic ACK',effectsPossible:true};},
 }),/result_agent_model_request_failed/);
 assert.equal(effects,1);assert.equal(calls,2,'no CLI retry after acknowledged external write');
 console.log('real Codex: external write ACK followed by 503 does not retry');
} finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true});}
