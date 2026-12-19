import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { constants, mkdtempSync, mkdirSync, writeFileSync, readFileSync, openSync, closeSync, rmSync, symlinkSync, linkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachClaudeProtocol, claudeLaunch } from '../src/result-agent/claude-cli.js';
import { claudeMessageStream, claudeChatRequest } from '../src/result-agent/claude-provider.js';
import { createExecutionSources } from '../src/result-agent/execution-sources.js';
import { verifyQuantitativeCandidate, assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
import { snapshotNativeOutputs } from '../src/result-agent/native-snapshot.js';
import { deactivateUntrustedUrls, truncateReply } from '../src/result-agent/reply-tolerance.js';
import { claudeProtocolAudit } from '../src/result-agent/claude-protocol-audit.js';
assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
const taskId='55555555-5555-4555-8555-555555555555',model='synthetic';
function protocol(events) {
 const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
 const sources=createExecutionSources(),audit={},errors=[],completed=[];
 sources.start('known','synthetic computation');sources.complete('known',{success:true,output:'731.25'});
 attachClaudeProtocol(child,{model,taskId,audit,executionSources:sources,maxBytes:4096,countBytes(){},timing:{startTurn(){},endTurn(){},item(){},imageToolRequested(){}},fail:e=>errors.push(e.message),complete:t=>completed.push(t)});
 for(const event of events)child.stdout.write((typeof event==='string'?event:JSON.stringify(event))+'\n');
 child.stdout.end();sources.finish();return {audit,errors,completed,sources:sources.read()};
}
const init={type:'system',subtype:'init',model,session_id:taskId,tools:['Bash','Synthetic.Unknown']};
const use={type:'assistant',session_id:taskId,message:{content:[{type:'tool_use',id:'u',name:'Synthetic.Unknown',input:{secret:'synthetic'}}]}};
const result={type:'result',subtype:'success',session_id:taskId,result:'Recovered'};
const error={type:'user',session_id:taskId,message:{role:'user',content:[{type:'tool_result',tool_use_id:'u',is_error:true,content:'No such tool'}]}};
const clean=protocol(['synthetic CLI banner',init,use,error,result]);
assert.deepEqual(clean.errors,[]);assert.deepEqual(clean.completed,['Recovered']);assert.equal(clean.audit.protocolRejectCount,3);assert.equal(clean.audit.protocolNonJsonLineCount,1);assert.equal(claudeProtocolAudit(clean.audit).protocol_non_json_line_count,1);
assert.equal(claudeProtocolAudit(clean.audit).protocol_reject_count,3);
assert.deepEqual(clean.sources.outputs,['731.25']);assert.equal(clean.sources.incomplete,false);
const unknown=protocol([init,use,{...error,message:{role:'user',content:[{...error.message.content[0],is_error:false}]}},result]);
assert.deepEqual(unknown.errors,[]);assert.equal(unknown.sources.incomplete,true);assert.deepEqual(unknown.sources.outputs,[]);
assert.equal(protocol([init,use,result]).sources.incomplete,true,'unpaired unknown tool cannot grant file evidence');
assert.deepEqual(protocol([{...init,model:'different'},result]).errors,['result_agent_claude_protocol_invalid']);
function stream(calls,finish='stop') {
 const events=[],s=claudeMessageStream({model,emit:(type,event)=>events.push(event)});
 s.push(Buffer.from('data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:calls},finish_reason:finish}]})+'\n\ndata: [DONE]\n\n'));
 s.finish();return events;
}
const repaired=stream([{index:0,function:{name:'Bash',arguments:'{"command":"echo synthetic"}'}}]);
const tool=repaired.find(x=>x.content_block?.type==='tool_use');assert.match(tool.content_block.id,/^call_/);
assert.equal(repaired.find(x=>x.type==='message_delta').delta.stop_reason,'tool_use');
const broken=stream([{index:0,id:'good',function:{name:'Bash',arguments:'{}'}},{index:1,id:'bad',function:{name:'Bash',arguments:'{"command":'}}],'tool_calls');
assert(!broken.some(x=>x.content_block?.type==='tool_use'));assert.equal(broken.find(x=>x.type==='message_delta').delta.stop_reason,'max_tokens');
const truncated=stream([{index:0,id:'complete-but-truncated',function:{name:'Bash',arguments:'{}'}}],'length');
assert(!truncated.some(x=>x.content_block?.type==='tool_use'));
assert.throws(()=>claudeChatRequest({model,stream:true,max_tokens:10,messages:[{role:'user',content:[{type:'image',source:{type:'url',url:'https://synthetic.invalid'}}]}]},{model}),/provider_invalid/,'remote images cannot add an egress path');
const root=mkdtempSync(join(tmpdir(),'result-tolerance-'));
try {
 const input=join(root,'outputs'),outbound=join(root,'outbound');mkdirSync(input);mkdirSync(outbound);
 const fd=openSync(input,constants.O_RDONLY|constants.O_DIRECTORY),out=openSync(outbound,constants.O_RDONLY|constants.O_DIRECTORY);
 const snap=more=>snapshotNativeOutputs({outputFd:fd,outboundFd:out,outboundPath:outbound,taskId,deadlineMs:Date.now()+5000,tolerateAttachments:true,...more});
 try {
  for(let i=0;i<7;i++)writeFileSync(join(input,'synthetic-'+i+'.txt'),'synthetic');
  const many=snap();assert.equal(many.length,6);assert.deepEqual(many.omissions,['file_limit']);
  for(let i=0;i<7;i++)unlinkSync(join(input,'synthetic-'+i+'.txt'));
  mkdirSync(join(input,'subdir'));writeFileSync(join(input,'large.txt'),'x'.repeat(65));writeFileSync(join(input,'small.txt'),'ok');
  const partial=snap({maxFileBytes:64});assert.deepEqual(partial.map(f=>f.name),['small.txt']);assert.deepEqual(partial.omissions,['directory','file_size']);
  symlinkSync(join(input,'small.txt'),join(input,'unsafe'));
  assert.throws(()=>snap(),/snapshot_failed/);unlinkSync(join(input,'unsafe'));
  linkSync(join(input,'small.txt'),join(input,'unsafe'));
  assert.throws(()=>snap(),/snapshot_failed/);unlinkSync(join(input,'unsafe'));
  const wrapper=join(root,'foreign-owner-python');
  writeFileSync(wrapper,`#!/usr/bin/env python3\nimport os,sys\noriginal=os.fstat\ndef foreign(fd):\n s=list(original(fd));s[4]+=1;return os.stat_result(s)\nos.fstat=foreign\nexec(sys.argv[2])\n`,{mode:0o700});
  assert.throws(()=>snap({python:wrapper}),/snapshot_failed/);
 } finally {closeSync(fd);closeSync(out);}
 const envelope={manifest:{columns:['amount'],row_count:1},rows:[{amount:'42.00'}]},source=Buffer.from(JSON.stringify(envelope));
 const verified=await verifyQuantitativeCandidate({candidate:'计算 731.25 元。独立结论。',envelope,source,files:[],outbound,taskId,python:process.env.DATA_MCP_TEST_PYTHON||'python3',deadlineMs:Date.now()+5000,executionSources:unknown.sources});
 assert.equal(verified.audit.numericStatus,'partial');assert(!verified.markdown.includes('731.25'));assert(verified.markdown.includes('独立结论'));
 const chartPath=join(root,'synthetic-chart.png');writeFileSync(chartPath,'synthetic chart bytes');
 const longVerified=await verifyQuantitativeCandidate({candidate:'字'.repeat(49995),envelope,source,files:[{path:chartPath,filename:'synthetic-chart.png',type:'chart'}],outbound,taskId,python:process.env.DATA_MCP_TEST_PYTHON||'python3',deadlineMs:Date.now()+5000});
 assert(longVerified.markdown.length<=50000);assert(longVerified.markdown.includes('已截断'));assertQuantitativeSeal(longVerified);
 assertQuantitativeSeal(verified);assert.throws(()=>assertQuantitativeSeal({...verified,markdown:verified.markdown+' changed'}),/seal_changed/);
 const allowed='https://synthetic.invalid/registered';
 const safe=deactivateUntrustedUrls('链接 https://synthetic.invalid/untrusted 和 '+allowed,[allowed]);
 assert(safe.includes('hxxps://synthetic[.]invalid/untrusted'));assert(safe.includes(allowed));assert(!safe.includes('https://synthetic.invalid/untrusted'));
 assert(deactivateUntrustedUrls('ｈｔｔｐｓ：／／synthetic.invalid/path').startsWith('hxxps://synthetic[.]invalid'));
 for(const number of ['12.5%','1,234']) {
  const prefix='文'.repeat(80-'\n\n正文过长，已截断。'.length-3);
  const shortened=truncateReply(prefix+number+'文'.repeat(20),80);
  assert.equal(shortened.replace(prefix,''),'\n\n正文过长，已截断。','no partial numeric token at JS cutoff');
 }
 const long=truncateReply('字'.repeat(50001));assert(long.length<=50000);assert(long.endsWith('正文过长，已截断。'));
 if(process.platform==='darwin') {
  const launch=claudeLaunch({binary:'/bin/echo',env:{PATH:process.env.PATH,RESULT_TASK_KEY:'synthetic'},root,inputPath:join(root,'input.json'),readonlyRoots:[],port:12345,model,instructions:'synthetic',taskId,maxAttempts:2});
  const args=launch.args;assert.equal(args[args.indexOf('--tools')+1],'Bash,Read,Write,Edit,Glob,Grep');
  assert.equal(launch.binary,'/usr/bin/sandbox-exec');assert(args[1].includes('(deny default)'));assert(args[1].includes('(deny file-write*'));
  assert(args[1].includes('localhost:12345'));assert(!args[1].includes('(allow network*)'));
 }
 console.log('result tolerance: unknown tools/banner, execution distrust and seal, stream repair, attachment skips/security, URL and truncation passed');
} finally {rmSync(root,{recursive:true,force:true});}
