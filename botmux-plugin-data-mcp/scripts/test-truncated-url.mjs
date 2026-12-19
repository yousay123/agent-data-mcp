import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {runNativeResultTask} from '../src/result-agent/native-cli.js';
import {deactivateUntrustedUrls} from '../src/result-agent/reply-tolerance.js';
assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
const root=mkdtempSync(join(tmpdir(),'truncated-url-')),cli=join(root,'cli');
const allowed='https://synthetic.invalid/resource?token='+'a'.repeat(100);
const text='x'.repeat(49950)+' '+allowed;
writeFileSync(cli,`#!${process.execPath}
const readline=require('node:readline');
readline.createInterface({input:process.stdin}).on('line',line=>{const p=JSON.parse(line);if(p.id!==undefined)process.stdout.write(JSON.stringify({id:p.id,result:p.method==='thread/start'?{thread:{id:'s'}}:p.method==='turn/start'?{turn:{id:'t'}}:{}})+'\\n');if(p.method==='turn/start'){process.stdout.write(JSON.stringify({method:'item/completed',params:{item:{type:'agentMessage',text:${JSON.stringify(text)}}}})+'\\n');process.stdout.write(JSON.stringify({method:'turn/completed',params:{turn:{status:'completed'}}})+'\\n');}});`,{mode:0o700});
try{
 const result=await runNativeResultTask({pluginHome:join(root,'plugin'),taskId:randomUUID(),config:{endpoint:new URL('http://127.0.0.1:1/model'),model:'synthetic',deadlineMs:Date.now()+5000},envelope:{manifest:{row_count:1},rows:[{v:'synthetic'}]},question:'Synthetic',outputs:['analysis'],trustedResourceUrls:[allowed],runtimeConfig:{value:k=>k==='DATA_MCP_RESULT_CLI_BIN'?cli:undefined},validateNarrative:(text,urls)=>deactivateUntrustedUrls(text,urls)});
 const links=result.markdown.match(/https?:\/\/[^\s]+/gu)||[];
 console.log(JSON.stringify({length:result.markdown.length,activeLinks:links,registeredLinkPreserved:result.markdown.includes(allowed)}));
 assert(links.length===0||links.every(url=>url===allowed),'truncation must not manufacture an unregistered clickable link');
}finally{rmSync(root,{recursive:true,force:true});}
