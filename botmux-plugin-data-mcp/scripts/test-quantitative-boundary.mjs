import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { quantitativePolicyEnabled, verifyQuantitativeCandidate, assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
import { safeQuantitativeAudit } from '../src/result-agent/quantitative-audit.js';
const root=mkdtempSync(join(tmpdir(),'numeric-boundary-'));
const envelope={manifest:{columns:['value']},rows:[{value:'1.25'},{value:'2.75'}]};
const source=Buffer.from(JSON.stringify(envelope));
const opts={envelope,source,files:[],outbound:root,taskId:randomUUID(),deadlineMs:Date.now()+30000};
try {
 for (const [configured, allowed] of [
  ['cli_synthetic', ['cli_synthetic']],
  ['cli_synthetic,cli_other', ['cli_synthetic', 'cli_other']],
  ['  cli_synthetic ,\tcli_other  ', ['cli_synthetic', 'cli_other']],
  ['cli_synthetic,not_an_app,cli_other', []],
  ['not_an_app,cli_synthetic', []],
  ['cli_synthetic,cli_OTHER', []],
  ['cli_synthetic,', []],
  ['cli_synthetic, ,cli_other', []],
  ['', []],
  [undefined, []],
  [123, []],
 ]) for (const protectedResult of [true, false]) for (const appId of ['cli_synthetic', 'cli_other', 'cli_synth', 'cli_outside', undefined]) {
  const runtimeConfig = { value: key => key === 'DATA_MCP_NUMERIC_VERIFICATION_TEST_APP_ID' ? configured : undefined };
  assert.equal(quantitativePolicyEnabled({protectedResult, appId, runtimeConfig}),
    protectedResult && allowed.includes(appId), JSON.stringify({configured, appId, protectedResult}));
 }
 const value=await verifyQuantitativeCandidate({...opts,candidate:'合计 4.00。错误 87654.32。结论保留。',executionSources:{outputs:['4.00'],commandCount:1}});
 assert(value.markdown.includes('4.00'));assert(!value.markdown.includes('87654.32'));assert(value.markdown.includes('结论保留'));
 assert.equal(value.audit.numericOmittedCount,1);assertQuantitativeSeal(value);
 assert.deepEqual(value.audit.numericSourceAudit.kinds,['source','execution']);
 // Independent synthetic comparison: current 420, previous 700.
 const negativeEvidence={outputs:['差额=-280 环比=-40.00% 调整=－19.25'],commandCount:1};
 const signed=await verifyQuantitativeCandidate({...opts,
  candidate:'差额 −280，环比 －40.0％。较上期减少 **280**，环比下降 40.00%。调整 -19.25。',
  executionSources:negativeEvidence});
 assert.equal(signed.audit.numericOmittedCount,0);
 assert.equal(signed.markdown,'差额 −280，环比 －40.0％。较上期减少 **280**，环比下降 40.00%。调整 -19.25。');
 assertQuantitativeSeal(signed);
 const parenthetical='环比下降 40.00%（减少 280）。环比下降 40.00% (减少 280)。';
 const parentheticalVerified=await verifyQuantitativeCandidate({...opts,candidate:parenthetical,executionSources:negativeEvidence});
 assert.equal(parentheticalVerified.markdown,parenthetical);
 assert.equal(parentheticalVerified.audit.numericOmittedCount,0);
 const withSubjects=[
  '本期数量较上期下降 280，环比减少 40.00%。',
  '当月的交易金额比上月减少 280 元，本月笔数环比下降 40.00%。',
 ];
 for(const candidate of withSubjects){
  const retained=await verifyQuantitativeCandidate({...opts,candidate,executionSources:negativeEvidence});
  assert.equal(retained.markdown,candidate);
 }
 for(const statement of ['本期数量较上期未下降 280。','本期数量较上期增加 280。','本期数量据说较上期下降 280。','本期数量较上期下降 281。']){
  const rejected=await verifyQuantitativeCandidate({...opts,candidate:statement,executionSources:negativeEvidence});
  assert.equal(rejected.audit.numericOmittedCount,1,statement);
 }
 for(const correction of ['（未减少 280）','（减少 +280）','（减少 281）']){
  const candidate='环比下降 40.00%'+correction+'。';
  const rejected=await verifyQuantitativeCandidate({...opts,candidate,executionSources:negativeEvidence});
  assert.equal(rejected.audit.numericOmittedCount,1,correction);
 }
 const unsigned=await verifyQuantitativeCandidate({...opts,
  candidate:'环比上升 40.00%。环比未下降 40.00%。环比下降 +40.00%。环比下降 41.00%。环比下降 89。计算倍数 100%。结语保留。',
  executionSources:negativeEvidence});
 assert.equal(unsigned.audit.numericOmittedCount,6);
 assert(!unsigned.markdown.includes('40.00%'));assert(!unsigned.markdown.includes('89'));
 assert(unsigned.markdown.includes('结语保留'));
 const noExecution=await verifyQuantitativeCandidate({...opts,candidate:'较上期减少 280，环比下降 40.00%（减少 280）。'});
 assert.equal(noExecution.audit.numericOmittedCount,3);
 const attachment=join(root,'synthetic.txt');writeFileSync(attachment,'INDEPENDENT_SYNTHETIC_ATTACHMENT');
 const file={path:attachment,filename:'synthetic.txt',type:'document'};
 const normal=await verifyQuantitativeCandidate({...opts,candidate:'合计 4.00。',files:[file],executionSources:{outputs:['4.00']}});
 assert.equal(normal.files.length,1,'ordinary attachments remain available');assert.equal(normal.markdown,'合计 4.00。');assertQuantitativeSeal(normal);
 const raster=await verifyQuantitativeCandidate({...opts,candidate:'合计 4.00。',files:[{...file,type:'chart'}],executionSources:{outputs:['4.00']}});
 assert.equal(raster.markdown,'合计 4.00。');assertQuantitativeSeal(raster);
 writeFileSync(attachment,'CHANGED');assert.throws(()=>assertQuantitativeSeal(normal),/seal_changed/);
 await assert.rejects(verifyQuantitativeCandidate({...opts,candidate:'结论。',deadlineMs:Date.now()-1}),/timeout/);
 const aborted=new AbortController();aborted.abort();await assert.rejects(verifyQuantitativeCandidate({...opts,candidate:'结论。',signal:aborted.signal}),/timeout/);
 const safe=safeQuantitativeAudit({...value.audit,outputs:['PRIVATE_OUTPUT'],command:'PRIVATE_COMMAND',rows:[{secret:'PRIVATE_ROW'}],numericSourceAudit:{...value.audit.numericSourceAudit,text:'PRIVATE_TEXT'}});
 assert(!JSON.stringify(safe).includes('PRIVATE'));
 assert.equal(safe.numericExecutionCommands,1);assert.equal(safe.numericOmittedCount,1);
 const projected=safeQuantitativeAudit({...value.audit,numericFileEvidenceSkipReasons:['failed_command','PRIVATE_SKIP_PATH','failed_command',123,{path:'PRIVATE_ROW'}]});
 assert.deepEqual(projected.numericFileEvidenceSkipReasons,['failed_command']);assert(!JSON.stringify(projected).includes('PRIVATE'));
 const skipped=await verifyQuantitativeCandidate({...opts,candidate:'错误 87654.32。结论保留。',executionSources:{outputs:[],incomplete:true,fileSkipReasons:['failed_command','PRIVATE_SKIP_PATH']}});
 assert.equal(skipped.audit.numericOmittedCount,1);assert.deepEqual(skipped.audit.numericFileEvidenceSkipReasons,['failed_command']);
 assert(!skipped.markdown.includes('failed_command'));assert(!skipped.markdown.includes('未能采集'));assert(skipped.markdown.includes('个数字无法与查询结果核对，已从正文删除'));

 const typed=await verifyQuantitativeCandidate({...opts,candidate:'金额 87654.32元。占比 65.43%。笔数 7654笔。其他 43.21。结论保留。'});
 assert.deepEqual(typed.audit.numericOmittedTypes,{amount:1,percentage:1,count:1,other:1});
 const typedSafe=safeQuantitativeAudit({...typed.audit,numericOmittedTypes:{amount:2,percentage:-1,count:NaN,other:'PRIVATE_RAW',PRIVATE_KEY:5}});
 assert.deepEqual(typedSafe.numericOmittedTypes,{amount:2,percentage:0,count:0,other:0});assert(!JSON.stringify(typedSafe).includes('PRIVATE'));
 for(const bad of [undefined,null,[],{amount:50001,percentage:Infinity,count:1.5,other:{raw:'PRIVATE'}}]){
  const projected=safeQuantitativeAudit({...typed.audit,numericOmittedTypes:bad});
  assert.deepEqual(projected.numericOmittedTypes,{amount:0,percentage:0,count:0,other:0});
 }
 console.log('numeric boundary: existing app opt-in, actual output values, partial omissions, generic artifacts, seal, deadline/cancel and audit projection passed');
}finally{rmSync(root,{recursive:true,force:true});}
