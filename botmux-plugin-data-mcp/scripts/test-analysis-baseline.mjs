import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync,statSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {createServer} from 'node:http';
import {standardCases} from './analysis-baseline/cases.mjs';
import {checkKeyNumbers,inspectCharts,checkExcel,grade,summarize} from './analysis-baseline/grade.mjs';
import {acquireRunLock} from './analysis-baseline/lock.mjs';
import {evaluate} from './analysis-baseline/runner.mjs';import {openCheckpoint} from './analysis-baseline/checkpoint.mjs';
import {runResultAgent} from '../src/mcp/run-result-agent.js';import {installFakeNativeCli} from './test-native-fixture.mjs';
import {quantitativeTestPython} from './quantitative-test-python.mjs';
assert.equal(process.env.BOTMUX_FENCED_RUN,'1');
const cases=standardCases(),byId=id=>cases.find(c=>c.id===id);
assert.equal(cases.length,20);assert.equal(new Set(cases.map(c=>c.id)).size,20);
assert.equal(cases.filter(c=>c.chartCount).length,2);assert.equal(cases.filter(c=>c.excelRows).length,2);
// Independent reference arithmetic, not dm_analysis or model-generated answers.
assert.equal(byId('daily-peak').expected[0].value,7*120+17*(6*7/2));
assert.equal(byId('group-share').expected[0].value,150/(150+250+400)*100);
assert.equal(byId('mom').expected.at(-1).value,(2000-1600)/1600*100);
assert.equal(byId('multi-trend').expected.at(-1).value,7*1000+125*21);
assert(checkKeyNumbers(byId('mom'),'本月 2000，上月 1600，差额 400，环比 25%。').every(k=>k.matched));
assert(!checkKeyNumbers({expected:[{id:'rate',labels:['环比'],value:25,unit:'percent'}]},'环比 25。')[0].matched);
assert(!checkKeyNumbers(byId('mom'),'本月 2000，上月 1600，差额 400，环比 2500%。').every(k=>k.matched));
assert(!checkKeyNumbers(byId('group-count'),'组甲 400。组乙 250。组丙 150。总计 800。').every(k=>k.matched));
assert(!checkKeyNumbers(byId('group-count'),'组甲 400，组乙 250，组丙 150，总计 800。').every(k=>k.matched));
assert(!grade(byId('group-count'),{markdown:'组甲400、组乙250、组丙150、总计800。'}).passed);
assert(!checkKeyNumbers({expected:[{id:'test',labels:['2032-01-05'],value:2032}]},'2032-01-05：没有数量。')[0].matched);
const zeroHour=byId('hourly-zero').expected.at(-1);
assert(checkKeyNumbers({expected:[zeroHour]},'| 2 | 0 |')[0].matched);
assert(!checkKeyNumbers({expected:[zeroHour]},'02:00 没有给出数量')[0].matched);
const chart=(values,extra={})=>'```vega-lite\n'+JSON.stringify({mark:'line',data:{values},encoding:{x:{field:'x',type:'quantitative'},y:{field:'y',type:'quantitative'}},...extra})+'\n```';
assert(inspectCharts(chart([{x:0,y:1}]),1).supported);
assert(!inspectCharts(chart(Array.from({length:501},(_,x)=>({x,y:1}))),1).supported);
assert(!inspectCharts(chart([],{layer:[]}),1).supported);
assert(!inspectCharts(chart([],{encoding:{x:{field:'x',type:'quantitative',axis:{}}}}),1).supported);
assert(!inspectCharts('```vega-lite\ninvalid\n```',1).supported);assert(!inspectCharts('',1).countMatches);
assert(!inspectCharts('```vega-lite\nnull\n```',1).supported);
assert(!inspectCharts(chart([],{encoding:{x:{}}}),1).supported);
assert(checkExcel(byId('summary-excel'),[[[['组','数量'],['组甲',300],['组乙',600]]]]).matched);
assert(!checkExcel(byId('summary-excel'),[[[['组','数量'],['组甲',300],['组乙',601]]]]).matched);
const detail=byId('detail-excel');
assert(checkExcel(detail,[[[['record_id','group','amount_cents'],...detail.excelRows]]]).matched);
assert(!checkExcel(detail,[[[['record_id','group','amount_cents'],...detail.excelRows.slice().reverse()]]]).matched);
assert(!checkExcel(detail,[[[['group','record_id','amount_cents'],...detail.excelRows.map(([a,b,c])=>[b,a,c])]]]).matched);
assert(!grade(byId('zero-baseline'),{markdown:'上期0，本期240，环比 Infinity%'}).passed);
assert(grade(byId('empty'),{markdown:'没有匹配记录。'}).passed);assert(!grade(byId('empty'),{markdown:'完成。'}).passed);
assert(!grade(byId('empty'),{markdown:'结果不为空，有匹配记录。'}).passed);
assert(!grade(byId('zero-baseline'),{markdown:'上期0，本期240，环比100%。上期为零，不计算环比百分比。'}).passed);
let active=0,peak=0,calls=0,tick=0;
const fake=async(result,args,config,timeout,capacity,context)=>{
 calls++;active++;peak=Math.max(peak,active);assert.equal(context.numericVerification,true);assert.equal(context.queryOrigin,'current_query');
 assert.equal(context.executeHostTool,undefined);assert(!Object.hasOwn(args,'expected'));assert(!Object.hasOwn(result,'expected'));
 await new Promise(r=>setImmediate(r));active--;tick+=20;
 const audit={modelAttemptCount:4,nativeCommandCount:2,numericOmittedCount:0,analysisHelperUsage:{status:'available',functions:{summarize:1}}};
 if(calls===1)throw Object.assign(Error('result_agent_failed'),{resultAgentAudit:{...audit,numericOmittedCount:3}});
 return {markdown:'Synthetic only',files:[],audit};
};
const result=await evaluate({runtimeConfig:{},pluginHome:'/synthetic',run:fake,now:()=>tick});
assert.equal(calls,60);assert.equal(peak,1);assert.equal(result.records.filter(r=>r.succeeded).length,59);
assert.equal(result.records[0].omittedNumbers,3);assert.equal(result.records[1].modelRounds,4);assert.equal(result.records[1].scriptRuns,2);assert.equal(result.records[1].helperUsed,true);
assert(!JSON.stringify(result).includes('Synthetic only'));
const summary=summarize(Array.from({length:10},(_,i)=>({category:'synthetic',elapsedMs:i+1,succeeded:true,passed:i<5,helperUsed:null,modelRounds:null,scriptRuns:null,omittedNumbers:null})))[0];
assert.equal(summary.medianMs,5);assert.equal(summary.p90Ms,9);assert.equal(summary.answerPassRate,.5);assert.equal(summary.averageScriptRuns,null);assert.equal(summary.helperUseRate,null);assert.equal(summary.omittedNumbers,null);
const root=mkdtempSync(join(tmpdir(),'analysis-baseline-'));let server;
try{
 const lease=await acquireRunLock(root,quantitativeTestPython());
 await assert.rejects(acquireRunLock(root,quantitativeTestPython()),/already_running/);lease.release();
 const second=await acquireRunLock(root,quantitativeTestPython());second.release();
 const meta={signature:'synthetic-fixed-signature',schemaVersion:1};let checkpoint=openCheckpoint(root,meta,cases);checkpoint.save(result.records.slice(0,3));
 writeFileSync(join(root,'checkpoint.json.tmp'),'INCOMPLETE_SYNTHETIC_RECORD');checkpoint=openCheckpoint(root,meta,cases);
 assert.equal(checkpoint.previous.length,3);assert.equal(statSync(join(root,'checkpoint.json')).mode&0o777,0o600);
 calls=0;const resumed=await evaluate({runtimeConfig:{},pluginHome:root,run:fake,previous:checkpoint.previous,onRecord:(r,rows)=>checkpoint.save(rows)});
 assert.equal(calls,57);assert.equal(resumed.records.length,60);assert.equal(new Set(resumed.records.map(r=>r.caseId+':'+r.repeat)).size,60);
 assert.equal(openCheckpoint(root,meta,cases).previous.length,60);assert.throws(()=>openCheckpoint(root,{signature:'different'},cases),/mismatch/);
 checkpoint.save([result.records[0],result.records[0]]);assert.throws(()=>openCheckpoint(root,meta,cases),/invalid/);
 // Actual CLI checkpoint/config integration, with an intentionally unconfigured
 // provider: all calls fail locally, so no real model or database is contacted.
 const localEnv=join(root,'private.env'),reports=join(root,'reports');
 const envText='DATA_MCP_RESULT_CLI_PYTHON='+quantitativeTestPython()+'\nDATA_MCP_RESULT_MODEL_REQUEST_TIMEOUT_MS=1000\nDATA_MCP_RESULT_MODEL_API_KEY=SYNTHETIC_SECRET_NOT_IN_REPORT\n';
 writeFileSync(localEnv,envText,{mode:0o600});
 const evaluator=fileURLToPath(new URL('./evaluate-analysis-baseline.mjs',import.meta.url));
 const baseArgs=[evaluator,'--env-file',localEnv,'--app-id','cli_synthetic','--agent-revision','a'.repeat(40)];
 execFileSync(process.execPath,[...baseArgs,'--output',reports],{timeout:60000,stdio:['ignore','pipe','pipe']});
 const runFolder=join(reports,readdirSync(reports)[0]),savedText=readFileSync(join(runFolder,'checkpoint.json'),'utf8');
 assert.equal(JSON.parse(savedText).records.length,60);assert(!savedText.includes('SYNTHETIC_SECRET_NOT_IN_REPORT'));
 execFileSync(process.execPath,[...baseArgs,'--resume',runFolder],{timeout:10000,stdio:['ignore','pipe','pipe']});
 writeFileSync(localEnv,envText.replace('TIMEOUT_MS=1000','TIMEOUT_MS=2000'),{mode:0o600});
 const changed=spawnSync(process.execPath,[...baseArgs,'--resume',runFolder],{timeout:10000,encoding:'utf8'});
 assert.equal(changed.status,1);assert(changed.stderr.includes('evaluation_checkpoint_mismatch'));
 assert.equal(readFileSync(join(runFolder,'checkpoint.json'),'utf8'),savedText);
 // Actual shared entry, isolated worker and the production native prompt.
 let observed=0;server=createServer(async(req,res)=>{let raw='';for await(const b of req)raw+=b;
  if(req.url==='/tokenize'){res.end(JSON.stringify({count:100,max_model_len:262144}));return;}
  const request=JSON.parse(raw);observed++;assert(request.user_request.includes('请列出组甲数量。'));assert(request.user_request.includes('本次已由数据服务实际执行查询'));
  assert.deepEqual(request.requested_outputs,['analysis']);assert.equal(request.rows.length,3);res.end(JSON.stringify({markdown:'组甲：150。',failedExecutionFirst:observed===1}));
 });await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;
 const cli=installFakeNativeCli(root,url+'/controller'),home=join(root,'worker');mkdirSync(home);
 const cfg={DATA_MCP_RESULT_MODEL_ENDPOINT:url+'/model',DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT:url+'/tokenize',DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS:'127.0.0.1',DATA_MCP_RESULT_MODEL:'synthetic',DATA_MCP_RESULT_CLI_BIN:cli,DATA_MCP_RESULT_CLI_PYTHON:quantitativeTestPython()};
 const traced=await evaluate({runtimeConfig:{value:k=>cfg[k]},pluginHome:home,cases:[{...byId('group-count'),question:'请列出组甲数量。'}],repeats:1,
  retainOutput:(_test,_repeat,output)=>{
   assert(output.trace.events.some(event=>event.tool==='execute_script'&&event.status==='failed'));
   assert.equal(output.trace.coverage,'partial'); // The fake CLI bypasses the inference proxy.
   return null;
  }});
 assert.equal(traced.records[0].failedOrRetriedScripts,1);assert.equal(observed,1);
 const authored=await runResultAgent(byId('group-count').result,{question:'请列出组甲数量。',requested_outputs:['analysis']},{value:k=>cfg[k]},90000,undefined,{pluginHome:home,numericVerification:true,queryOrigin:'current_query'});
 assert(authored.markdown.includes('150'));assert(authored.quantitativeSeal);assert.equal(observed,2);
 assert(!Object.hasOwn(authored.audit,'evaluationTrace'));
 console.log('analysis baseline: 20 synthetic cases, key-number/percent/chart/workbook grading, sequential 60 runs, metrics/quantiles, atomic checkpoint/resume and actual shared isolated entry passed');
}finally{if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}rmSync(root,{recursive:true,force:true});}
