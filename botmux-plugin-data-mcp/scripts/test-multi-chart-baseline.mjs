import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { standardCases } from './analysis-baseline/cases.mjs';
import { casesForSuite } from './analysis-baseline/case-suites.mjs';
import { loadHostChart } from './analysis-baseline/host-chart.mjs';
import { grade, summarize } from './analysis-baseline/grade.mjs';
import { evaluate } from './analysis-baseline/runner.mjs';
import { saveAttemptOutput } from './analysis-baseline/outputs.mjs';
import { openCheckpoint } from './analysis-baseline/checkpoint.mjs';
import { rescoreRun } from './analysis-baseline/rescore.mjs';
import { quantitativeTestPython } from './quantitative-test-python.mjs';
assert.equal(process.env.BOTMUX_FENCED_RUN,'1');
const hostRoot=process.env.DATA_MCP_BENCHMARK_HOST_ROOT;
assert(hostRoot,'set DATA_MCP_BENCHMARK_HOST_ROOT to the host checkout/build used for chart validation');
const host=await loadHostChart(hostRoot),cases=casesForSuite('multi-chart');
assert.equal(cases.length,4);assert.equal(cases.filter(test=>test.observation).length,1);
assert.deepEqual(casesForSuite(),standardCases());assert.equal(casesForSuite().length,20);
assert.throws(()=>casesForSuite('unknown'),/suite_invalid/);
// Independent arithmetic, separate from the long-form point oracle.
assert.equal(cases[0].expected[0].value,6*160+13*15);
assert.equal(cases[0].expected[1].value,6*140+11*15);
assert.deepEqual(cases[1].expected.map(k=>k.value),[6*170+12*15,6*150+10*15,6*130+8*15]);
assert.deepEqual(cases[2].expected.map(k=>k.value),[5*140+17*10,5*115+13*10]);
const spec=test=>({mark:test.chartSeries.mark,data:{values:test.chartSeries.points.map(point=>({dimension:point.dimension,metric:point.metric,value:point.value}))},
 encoding:{x:{field:'dimension',type:test.chartSeries.dimension==='日期'?'temporal':'nominal'},y:{field:'value',type:'quantitative'},color:{field:'metric',type:'nominal'}}});
const fence=value=>'```vega-lite\n'+JSON.stringify(value)+'\n```';
const narrative=test=>test.expected.map(k=>k.id+'：'+k.value+'。').join('\n');
const answer=(test,chart=spec(test))=>narrative(test)+'\n'+fence(chart);
for(const test of cases.filter(test=>!test.observation)){
 const chart=spec(test),good=grade(test,{markdown:answer(test,chart)},[],host);
 assert(good.passed,test.id);assert(good.charts.seriesMatch&&good.charts.dataPointsMatch&&good.charts.legendNamesMatch);
 assert.equal(good.charts.nativeAccepted,1);assert.equal(good.charts.nativeDegraded,0);
 const change=mutate=>{const bad=structuredClone(chart);mutate(bad);assert(!grade(test,{markdown:answer(test,bad)},[],host).passed,test.id);};
 change(c=>{c.data.values[0].value+=1;});
 change(c=>{c.data.values[0].value+=0.001;});
 change(c=>{c.data.values.pop();});
 change(c=>{c.data.values[0]={...c.data.values[1]};});
 change(c=>{c.data.values[0].dimension='different-synthetic-category';});
 change(c=>{c.data.values[0].metric='renamed-metric';});
 change(c=>{c.data.values=c.data.values.filter(row=>row.metric!==test.chartSeries.metrics[0]);});
 change(c=>{delete c.encoding.color;});
 change(c=>{c.transform=[{fold:['M1','M2'],as:['metric','value']}];});
 change(c=>{c.mark=test.chartSeries.mark==='line'?'bar':'line';});
 assert(!grade(test,{markdown:narrative(test)},[],host).passed);
 assert(!grade(test,{markdown:answer(test)+'\n'+fence(chart)},[],host).passed);
 assert(!grade(test,{markdown:answer(test).replace(String(test.expected[0].value),String(test.expected[0].value+1))},[],host).passed);
}
assert(grade(cases[0],{markdown:'注册总计1155，激活合计1005。\n'+fence(spec(cases[0]))},[],host).passed);
const bar=grade(cases[2],{markdown:answer(cases[2])},[],host);
assert(bar.passed);assert(bar.charts.layoutLimitations.includes('host_bar_side_by_side_unavailable'));
// A wide table + fold is judged by the actual host converter, not copied policy.
const wide=spec(cases[0]);wide.data.values=cases[0].result.rows;wide.transform=[{fold:['注册数','激活数']}];
assert.equal(host.convert(JSON.stringify(wide)).ok,false);
assert(!grade(cases[0],{markdown:answer(cases[0],wide)},[],host).passed);
const observation=cases[3];
for(const [body,handling] of [[fence(spec(observation)),'single_chart'],[fence(spec(observation))+'\n'+fence(spec(observation)),'split_charts'],['量级差距很大，需要说明展示选择。','no_inline_chart'],['![合成图](synthetic-chart.png)','single_chart']]){
 const judged=grade(observation,{markdown:body},[],host);assert.equal(judged.passed,null);assert.equal(judged.observation.handling,handling);
}
const imageObservation=grade(observation,{markdown:'![图一](synthetic-1.png)\n![图二](synthetic-2.png)'},[],host);assert.equal(imageObservation.passed,null);assert.equal(imageObservation.observation.handling,'split_charts');assert.equal(imageObservation.observation.inlineImageCount,2);
const unsupported=grade(observation,{markdown:'```vega-lite\nnot json\n```'},[],host);
assert.equal(unsupported.passed,null);assert.equal(unsupported.charts.nativeDegraded,1);
assert.equal(summarize([{category:'observation',passed:null,succeeded:true,elapsedMs:1}])[0].answerPassRate,null);
assert.equal(summarize([{category:'legacy',passed:true,succeeded:true,elapsedMs:1},{category:'legacy',succeeded:true,elapsedMs:2}])[0].answerPassRate,0.5);
const legacy=standardCases().find(test=>test.id==='mom');
assert(grade(legacy,{markdown:'本月2000，上月1600，差额400，环比25%。'},[],{convert(){throw Error('must not affect old twenty');}}).passed);
const root=mkdtempSync(join(tmpdir(),'multi-chart-baseline-'));
try{
 // The source-only path used in CI imports exactly the host's two real modules.
 const sourceHost=join(root,'host-source');mkdirSync(join(sourceHost,'src/im/lark'),{recursive:true,mode:0o700});
 for(const file of ['vega-lite-chart.ts','table-style.ts'])copyFileSync(join(hostRoot,'src/im/lark',file),join(sourceHost,'src/im/lark',file));
 const sourceValidator=await loadHostChart(sourceHost);
 for(const test of cases)assert.deepEqual(sourceValidator.convert(JSON.stringify(spec(test))),host.convert(JSON.stringify(spec(test))));
 // Rebuilding the same host path must change both its snapshot and behavior.
 const cacheHost=join(root,'cache-host');mkdirSync(join(cacheHost,'dist/im/lark'),{recursive:true,mode:0o700});
 const cacheFile=join(cacheHost,'dist/im/lark/vega-lite-chart.js');
 writeFileSync(cacheFile,"export function convertVegaLiteFence(){return {ok:false,reason:'A'};}");const firstHost=await loadHostChart(cacheHost);
 writeFileSync(cacheFile,"export function convertVegaLiteFence(){return {ok:false,reason:'B'};}");const secondHost=await loadHostChart(cacheHost);
 assert.notEqual(firstHost.fingerprint,secondHost.fingerprint);assert.equal(firstHost.convert('').reason,'A');assert.equal(secondHost.convert('').reason,'B');
 const runFolder=join(root,'run');mkdirSync(runFolder,{mode:0o700});
 const metadata={signature:'a'.repeat(64),runtimeHash:'b'.repeat(64),agentRevision:'c'.repeat(40),evaluatorRevision:'d'.repeat(40),repeats:3,suite:'multi-chart',hostChartFingerprint:host.fingerprint};
 const checkpoint=openCheckpoint(runFolder,metadata,cases);let calls=0,active=0,peak=0;
 const result=await evaluate({runtimeConfig:{},pluginHome:root,cases,chartValidator:host,
  run:async(result,args)=>{calls++;active++;peak=Math.max(peak,active);await new Promise(resolve=>setImmediate(resolve));active--;
   const test=cases.find(test=>test.result.query_id===result.query_id);assert(!Object.hasOwn(args,'expected'));assert(!Object.hasOwn(result,'chartSeries'));
   return {markdown:answer(test),audit:{modelAttemptCount:1,nativeCommandCount:1,numericOmittedCount:0,analysisHelperUsage:{status:'available',functions:{}}}};},
  retainOutput:(test,repeat,output)=>saveAttemptOutput(runFolder,test,repeat,output),onRecord:(record,records)=>checkpoint.save(records)});
 assert.equal(calls,12);assert.equal(peak,1);assert.equal(result.records.filter(record=>record.passed===true).length,9);assert.equal(result.records.filter(record=>record.passed===null).length,3);
 assert.equal(result.summary[0].answerPassRate,1);assert.equal(result.summary[0].scoredRuns,9);assert.equal(result.summary[0].observationRuns,3);assert.equal(result.summary[0].observationHandling.single_chart,3);
 const checkpointPath=join(runFolder,'checkpoint.json'),originalCheckpoint=readFileSync(checkpointPath);
 const mixed=JSON.parse(originalCheckpoint);mixed.metadata.suite='baseline';writeFileSync(checkpointPath,JSON.stringify(mixed),{mode:0o600});
 assert.throws(()=>rescoreRun(runFolder,{outputRoot:join(root,'mixed-suite'),chartValidator:host}),/checkpoint_invalid/);
 mixed.metadata.suite='unknown';writeFileSync(checkpointPath,JSON.stringify(mixed),{mode:0o600});
 assert.throws(()=>rescoreRun(runFolder,{outputRoot:join(root,'unknown-suite'),chartValidator:host}),/suite_invalid/);
 writeFileSync(checkpointPath,originalCheckpoint,{mode:0o600});
 const reread=rescoreRun(runFolder,{outputRoot:join(root,'reports'),chartValidator:host});
 assert.deepEqual(reread.records.map(record=>record.passed),result.records.map(record=>record.passed));
 assert.equal(reread.summary[0].scoredRuns,9);assert.equal(reread.summary[0].observationRuns,3);
 assert.throws(()=>rescoreRun(runFolder,{outputRoot:join(root,'missing-validator')}),/host_chart_required/);
 await assert.rejects(evaluate({runtimeConfig:{},pluginHome:root,cases,run(){throw Error('must not call model');}}),/host_chart_required/);
 const fail=await evaluate({runtimeConfig:{},pluginHome:root,cases:[observation],chartValidator:host,repeats:1,run:async()=>{throw Error('result_agent_failed');}});
 assert.equal(fail.records[0].succeeded,false);assert.equal(fail.records[0].passed,null);assert.equal(fail.summary[0].answerPassRate,null);
 const localEnv=join(root,'private.env');writeFileSync(localEnv,'DATA_MCP_RESULT_CLI_PYTHON='+quantitativeTestPython()+'\n',{mode:0o600});
 const evaluator=fileURLToPath(new URL('./evaluate-analysis-baseline.mjs',import.meta.url));
 const listed=JSON.parse(execFileSync(process.execPath,[evaluator,'--list','--suite','multi-chart'],{encoding:'utf8'}));assert.equal(listed.length,4);
 const cliArgs=[evaluator,'--env-file',localEnv,'--app-id','cli_synthetic','--agent-revision','e'.repeat(40),'--suite','multi-chart','--host-root',sourceHost];
 execFileSync(process.execPath,[...cliArgs,'--output',join(root,'cli-runs'),'--run-label','multi-chart-before'],{stdio:['ignore','pipe','pipe'],timeout:60000});
 const folder=join(root,'cli-runs',readdirSync(join(root,'cli-runs'))[0]),saved=readFileSync(join(folder,'checkpoint.json'),'utf8'),cp=JSON.parse(saved);
 assert.equal(cp.records.length,12);assert.equal(cp.metadata.caseCount,4);assert.equal(cp.metadata.suite,'multi-chart');assert.match(cp.metadata.hostChartFingerprint,/^[a-f0-9]{64}$/);
 assert(cp.records.every(record=>cases.some(test=>test.id===record.caseId)));assert.equal(cp.records.filter(record=>record.passed===null).length,3);
 execFileSync(process.execPath,[...cliArgs,'--resume',folder],{stdio:['ignore','pipe','pipe'],timeout:10000});assert.equal(readFileSync(join(folder,'checkpoint.json'),'utf8'),saved);
 // A newly built host policy at the same root must not resume the old snapshot.
 mkdirSync(join(sourceHost,'dist/im/lark'),{recursive:true,mode:0o700});
 writeFileSync(join(sourceHost,'dist/im/lark/vega-lite-chart.js'),"export function convertVegaLiteFence(){return {ok:false,reason:'synthetic_new_policy'};}");
 const newHostResume=spawnSync(process.execPath,[...cliArgs,'--resume',folder],{encoding:'utf8',timeout:10000});
 assert.equal(newHostResume.status,1);assert(newHostResume.stderr.includes('checkpoint_mismatch'));assert.equal(readFileSync(join(folder,'checkpoint.json'),'utf8'),saved);
 const changed=spawnSync(process.execPath,[...cliArgs.filter(value=>value!=='--suite'&&value!=='multi-chart'),'--resume',folder],{encoding:'utf8',timeout:10000});
 assert.equal(changed.status,1);assert(changed.stderr.includes('checkpoint_mismatch'));assert.equal(readFileSync(join(folder,'checkpoint.json'),'utf8'),saved);
 console.log('multi-chart baseline: original twenty unchanged; four-only 12-run suite; real host JS/TS conversion; exact series/legend/points; known stacked bar limitation; observation excluded; local storage/rescore/resume passed');
}finally{rmSync(root,{recursive:true,force:true});}
