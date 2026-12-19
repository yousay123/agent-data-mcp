import assert from 'node:assert/strict';
import {evaluate} from './analysis-baseline/runner.mjs';
import {summarize,summaryMarkdown} from './analysis-baseline/grade.mjs';
import {standardCases} from './analysis-baseline/cases.mjs';
const test=standardCases()[0];
const run=async()=>({markdown:'',audit:{analysisHelperUsage:{status:'available',functions:{summarize:2,compare:3,chart:1,render_reply:1,check:1}}}});
const {records,summary}=await evaluate({cases:[test],repeats:2,run});
assert.deepEqual(records.map(r=>r.helperCallCount),[8,8]);assert.equal(summary[0].helperCalls,16);assert.equal(summary[0].helperCallCountUnknown,0);
assert(summaryMarkdown(summary).includes('| 16 | 0 |'));
for(const status of ['partial','unavailable']){const result=await evaluate({cases:[test],repeats:1,run:async()=>({markdown:'',audit:{analysisHelperUsage:{status,functions:{summarize:2}}}})});assert.equal(result.records[0].helperCallCount,null);assert.equal(result.summary[0].helperCalls,null);assert.equal(result.summary[0].helperCallCountUnknown,1);}
const legacy=records.map(({helperCallCount,...row})=>row);assert(!Object.hasOwn(summarize(legacy)[0],'helperCalls'));
console.log('helper counts: available total, partial/unknown distinction and legacy summary unchanged passed');
// Real persisted output/checkpoint round-trip, including old missing counters.
const {mkdtempSync,writeFileSync,readFileSync,rmSync}=await import('node:fs');
const {join}=await import('node:path');const {tmpdir}=await import('node:os');
const {saveAttemptOutput}=await import('./analysis-baseline/outputs.mjs');
const {rescoreRun}=await import('./analysis-baseline/rescore.mjs');
const folder=mkdtempSync(join(tmpdir(),'helper-count-rescore-'));
try{
 const saved=[8,null,undefined].map((count,i)=>{const row={...records[0],repeat:i+1,outputFile:saveAttemptOutput(folder,test,i+1,{markdown:'',workbooks:[]})};if(count===undefined)delete row.helperCallCount;else row.helperCallCount=count;return row;});
 const metadata={signature:'a'.repeat(64),runtimeHash:'b'.repeat(64),agentRevision:'c'.repeat(40),evaluatorRevision:'d'.repeat(40)};
 const cp=join(folder,'checkpoint.json');writeFileSync(cp,JSON.stringify({metadata,records:saved}),{mode:0o600});
 const before=readFileSync(cp),report=rescoreRun(folder);
 assert.deepEqual(report.records.map(r=>r.helperCallCount),[8,null,undefined]);assert(!Object.hasOwn(report.records[2],'helperCallCount'));
 assert.deepEqual(readFileSync(cp),before);assert.equal(report.summary[0].helperCalls,8);assert.equal(report.summary[0].helperCallCountUnknown,2);
 for(const count of [-1,0.5,Number.MAX_SAFE_INTEGER+1]){const invalid=structuredClone(saved);invalid[0].helperCallCount=count;writeFileSync(cp,JSON.stringify({metadata,records:invalid}),{mode:0o600});assert.throws(()=>rescoreRun(folder),/checkpoint_invalid/);}
}finally{rmSync(folder,{recursive:true,force:true});}
console.log('helper count rescore: saved count/null/legacy missing retained, source checkpoint unchanged, invalid count refused');
