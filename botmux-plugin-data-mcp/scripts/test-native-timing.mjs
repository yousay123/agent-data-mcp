import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeTiming, safeNativeTiming, nativeTimingAudit, combineNativeTiming } from '../src/result-agent/native-timing.js';
import { createEvaluationTrace, safeEvaluationTrace } from '../src/result-agent/evaluation-trace.js';
import { ResultStore } from '../src/mcp/result-store.js';

let clock = 0;
const timing = createNativeTiming(() => clock);
clock = 10; timing.startTurn();
const a = timing.provider();
clock = 20; a.firstByte(); a.firstByte();
const b = timing.provider();
clock = 40; a.end(true); a.end(false);
clock = 50; b.end(false);
timing.item('item/started', { type:'commandExecution', id:'private-id', command:'must not escape' });
clock = 60; timing.item('item/started', { type:'fileChange', id:'second-private-id' });
clock = 70; timing.item('item/completed', { type:'commandExecution', id:'private-id', exitCode:1, durationMs:20 });
timing.item('item/completed', { type:'commandExecution', id:'private-id', exitCode:1, durationMs:20 });
clock = 90; timing.item('item/completed', { type:'fileChange', id:'second-private-id', status:'completed' });
timing.item('item/completed', { type:'agentMessage', id:'ignored', text:'must not escape' });
timing.endTurn();
const endSnapshot = timing.snapshot(); clock = 95; endSnapshot(); endSnapshot();
const values = timing.read();
assert.equal(values.nativeStartupMs,10);
assert.equal(values.nativeTurnMs,80);
assert.equal(values.nativeSnapshotMs,5);
assert.equal(values.nativeProviderTotalMs,60);
assert.equal(values.nativeProviderWallMs,40);
assert.equal(values.nativeProviderMaxMs,30);
assert.equal(values.nativeProviderCompletedCount,1);
assert.equal(values.nativeProviderFailedCount,1);
assert.equal(values.nativeProviderFirstByteCount,1);
assert.equal(values.nativeProviderFirstByteTotalMs,10);
assert.equal(values.nativeToolCount,2);
assert.equal(values.nativeToolFailedCount,1);
assert.equal(values.nativeToolWallMs,40);
assert.equal(values.nativeToolTotalMs,50);
assert.equal(values.nativeCommandExecutionMs,20);
assert.equal(values.nativeFileChangeCount,1);
assert.equal(values.nativeToolIncompleteCount,0);
const unfinished = timing.provider();
timing.item('item/started',{type:'commandExecution',id:'unfinished'});
clock = 100;
assert.equal(timing.read().nativeProviderIncompleteCount,1);
assert.equal(timing.read().nativeToolIncompleteCount,1);
unfinished.end(false);
assert.equal(timing.read().nativeProviderIncompleteCount,0);
assert.deepEqual(safeNativeTiming({nativeTurnMs:-1,nativeToolCount:'secret',nativeSnapshotMs:Infinity,command:'secret'}),{});
assert.deepEqual(nativeTimingAudit({nativeTurnMs:80,body:'secret'}),{native_turn_ms:80});
assert.deepEqual(combineNativeTiming({nativeTurnMs:80,nativeProviderMaxMs:30},{nativeTurnMs:20,nativeProviderMaxMs:10}),{nativeTurnMs:100,nativeProviderMaxMs:30});
assert.deepEqual(combineNativeTiming({nativeTurnMs:80},{promptTokens:40}),{nativeTurnMs:80});

const images = createNativeTiming(() => clock);
const privateImage = 'data:image/png;base64,PRIVATE_IMAGE_BYTES';
const imageInput = { input: [
  { role:'user', content:[{type:'input_image',image_url:privateImage}] },
  { type:'function_call_output', output:[{type:'input_image',file_id:'PRIVATE_FILE_ID'}] },
  { type:'function_call', arguments:JSON.stringify({type:'input_image',image_url:privateImage}), content:[{type:'input_image',image_url:privateImage}] },
  { role:'user', content:JSON.stringify({type:'input_image',image_url:privateImage}) },
  { role:'user', content:[{type:'input_text',text:privateImage},{type:'input_image',image_url:''}] },
] };
const withImages = images.provider(Buffer.from('protected body'), imageInput);
assert.equal(images.read().nativeProviderImagePartCount,2);
assert.equal(images.read().nativeProviderImageInFlightCount,1);
assert.equal(images.read().nativeProviderImageDispatchedCount,0);
withImages.dispatched(); withImages.dispatched();
withImages.firstByte(); // HTTP headers alone are not a completed image request.
assert.equal(images.read().nativeProviderImageCompletedCount,0);
withImages.end('completed'); withImages.end('failed');
images.provider(undefined,imageInput).end('failed');
for (const outcome of ['interrupted','cancelled','incomplete']) images.provider(undefined,imageInput).end(outcome);
images.provider(undefined,{input:'image-looking text'}).end('completed');
images.imageToolRequested('private-call'); images.imageToolRequested('private-call');
images.imageToolRequested(undefined); images.imageToolRequested('');
images.item('item/completed',{type:'imageView',id:'private-view',path:'/private/final.png'});
images.item('item/completed',{type:'imageView',id:'private-view',path:'/private/final.png'});
const imageCounts=images.read();
assert.equal(imageCounts.nativeImageToolRequestedCount,1);
assert.equal(imageCounts.nativeImageViewEventCount,1);
assert.equal(imageCounts.nativeProviderImageRequestCount,5);
assert.equal(imageCounts.nativeProviderImageDispatchedCount,1);
assert.equal(imageCounts.nativeProviderImagePartCount,10); // History parts, not unique files.
assert.equal(imageCounts.nativeProviderImageCompletedCount,1);
assert.equal(imageCounts.nativeProviderImageFailedCount,1);
assert.equal(imageCounts.nativeProviderImageUnconfirmedCount,3);
assert.equal(imageCounts.nativeProviderImageInFlightCount,0);
assert(!/PRIVATE|private|base64/u.test(JSON.stringify(imageCounts)));
assert.deepEqual(nativeTimingAudit({nativeImageViewEventCount:1,nativeProviderImagePartCount:'PRIVATE_IMAGE'}),{native_image_view_event_count:1});

// Independent synthetic timeline: a read, a failed command and its exact repeat.
clock=0;
const evaluation=createEvaluationTrace(()=>clock), recorded=createNativeTiming(()=>clock,evaluation);
const first=recorded.provider(Buffer.from('synthetic-private-prompt'));
clock=10;first.end('completed');
const read={id:'synthetic-private-read',type:'commandExecution',commandActions:[{type:'read',path:'synthetic-private-path'}]};
recorded.item('item/started',read);
clock=13;recorded.item('item/completed',{...read,exitCode:0});
const command={id:'synthetic-private-command',type:'commandExecution',command:'synthetic-private-script',cwd:'/synthetic-private'};
recorded.item('item/started',command);
const syntheticFrame='  File "synthetic-private-path", line 7, in <module>\n    synthetic_private_code()';
const syntheticStack='Traceback (most recent call last):\n'+syntheticFrame;
clock=19;recorded.item('item/completed',{...command,status:'failed',
  aggregatedOutput:syntheticStack+'\nKeyError: synthetic-private-value'});
const second=recorded.provider();clock=23;second.end('completed');
const repeat={...command,id:'synthetic-private-repeat'};
recorded.item('item/started',repeat);clock=30;
recorded.item('item/completed',{...repeat,exitCode:0});
recorded.item('item/completed',{...repeat,exitCode:0});
evaluation.addHelpers({events:[{tool:'helper_function',function:'compare',status:'completed',started:25,elapsedMs:2,
  text:'synthetic-private-body'}]});
const trace=evaluation.read(2);
assert.equal(trace.coverage,'complete');
assert.deepEqual(trace.events.map(event=>[event.tool,event.status,event.round,event.elapsedMs,event.retry]),[
  ['model','completed',1,10,undefined],['read_file','completed',1,3,undefined],
  ['execute_script','failed',1,6,false],['model','completed',2,4,undefined],
  ['execute_script','completed',2,7,true],['helper_function','completed',2,2,undefined],
]);
assert.equal(trace.events.at(-1).function,'compare');
assert.equal(trace.events.find(event=>event.status==='failed').errorType,'KeyError');
assert(!Object.hasOwn(trace.events.find(event=>event.retry),'errorType'));
assert(!JSON.stringify(trace).includes('synthetic-private'));
assert.equal(evaluation.read(3).coverage,'partial');
const concurrent=createEvaluationTrace(()=>clock), overlap=createNativeTiming(()=>clock,concurrent);
const one=overlap.provider(), two=overlap.provider(); one.end('completed'); two.end('completed');
overlap.item('item/started',read); overlap.item('item/completed',{...read,exitCode:0});
assert.equal(concurrent.read(2).events.find(event=>event.tool==='read_file').round,null);

assert.deepEqual(safeEvaluationTrace({coverage:'complete',events:[{round:1,tool:'helper_function',function:'synthetic-private',
  status:'completed',elapsedMs:1}]}),{coverage:'partial',events:[]});

const cases=createEvaluationTrace(()=>clock), errors=createNativeTiming(()=>clock,cases);
errors.provider().end('completed');
const sampleFailures=[
  [{stderr:syntheticStack+'\nTypeError: synthetic-private-stderr'},'TypeError'],
  [{stderr:'KeyError: synthetic-private-short',diagnosticOutput:syntheticStack+'\nModuleNotFoundError: synthetic-private-fallback'},'ModuleNotFoundError'],
  [{stderr:'  File "synthetic-private-path", line 7\n    synthetic code\n    ^\nSyntaxError: synthetic-private-syntax'},'SyntaxError'],
  [{stderr:syntheticStack+'\njson.decoder.JSONDecodeError: synthetic-private-json'},'JSONDecodeError'],
  [{stderr:syntheticStack+'\nCustomSyntheticError: synthetic-private-custom'},'unknown'],
  [{stderr:'KeyError: synthetic-private-unframed'},'unknown'],
  [{stderr:'synthetic-private-shell: command not found'},'unknown'],
  [{stderr:syntheticStack+'\nKeyError: synthetic-private-truncated'+'x'.repeat(8192)},'unknown'],
];
for(const [index,[observed]] of sampleFailures.entries()){
 const item={...command,id:'synthetic-private-case-'+index};
 errors.item('item/started',item);
 errors.item('item/completed',{...item,status:'failed'},observed);
}
const classified=cases.read(1);
assert.deepEqual(classified.events.filter(event=>event.tool==='execute_script').map(event=>event.errorType),
  sampleFailures.map(([,expected])=>expected));
assert(!JSON.stringify(classified).includes('synthetic-private'));
const projected=safeEvaluationTrace({coverage:'complete',events:[{
 round:1,tool:'execute_script',status:'failed',elapsedMs:1,errorType:'synthetic-private-type',stderr:'synthetic-private-body',
}]});
assert.equal(projected.events[0].errorType,'unknown');
assert(!JSON.stringify(projected).includes('synthetic-private'));

const prefixTrace=createEvaluationTrace(()=>clock), chat=createNativeTiming(()=>clock,prefixTrace);
const firstMessage={role:'system',content:'synthetic-private-instruction'};
const extraMessage={role:'user',content:'synthetic-private-submission'};
chat.provider(undefined,undefined,{messages:[firstMessage],tools:[]}).end(true);
const appended=chat.provider(undefined,undefined,{messages:[firstMessage,extraMessage],tools:[]});
appended.cacheUsage(98,67);
appended.end(true);
const changed=chat.provider(undefined,undefined,{messages:[{...firstMessage,content:'synthetic-private-change'},extraMessage],tools:[]});
changed.cacheUsage(12,13);
changed.end(true);
const cache=prefixTrace.read(3);
assert.deepEqual(cache.events.map(event=>[event.prefixPreserved,event.promptTokens,event.cachedTokens]),
 [[undefined,undefined,undefined],[true,98,67],[false,undefined,undefined]]);
assert(!JSON.stringify(cache).includes('synthetic-private'));

const root=mkdtempSync(join(tmpdir(),'numeric-timing-audit-'));
try {
  const store=new ResultStore({pluginHome:root,secret:'x'.repeat(32)});
  store.audit({unionId:'on_test',appId:'cli_test',sessionId:'test'},'test','test',1,'result_agent_succeeded',1000,
    {...values,...Object.fromEntries(Object.entries(imageCounts).filter(([key])=>key.includes('Image'))),
      cachedPromptTokens:123,evaluationTrace:trace,command:'must not escape',nativePrivateText:'must not escape'});
  const audit=JSON.parse(readFileSync(join(root,'active-results-v1/audit.jsonl'),'utf8'));
  assert.equal(audit.native_provider_image_request_count,5);
  assert.equal(audit.native_image_view_event_count,1);
  assert.equal(audit.native_provider_wall_ms,40);
  assert.equal(audit.native_tool_failed_count,1);
  assert.equal(audit.cached_prompt_tokens,123);
  assert(!Object.keys(audit).some(key=>key.toLowerCase().includes('evaluationtrace')));
  assert(!JSON.stringify(audit).includes('must not escape'));
  assert(Object.keys(audit).filter(key=>key.startsWith('native_')).every(key=>Number.isSafeInteger(audit[key])));
} finally { rmSync(root,{recursive:true,force:true}); }
console.log('native timing: parallel intervals, duplicate events, failures, incomplete work and numeric-only audit passed');
