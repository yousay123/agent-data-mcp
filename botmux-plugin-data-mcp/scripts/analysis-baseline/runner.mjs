import { runResultAgent } from '../../src/mcp/run-result-agent.js';
import { safeEvaluationTrace } from '../../src/result-agent/evaluation-trace.js';
import { grade, summarize } from './grade.mjs';
import { standardCases } from './cases.mjs';
import { RESULT_TOOL_TIMEOUT_MS } from '../../src/result-agent/execution-budget.js';

// Injection belongs to the offline evaluator, never to the production entry.
export async function evaluate({runtimeConfig,pluginHome,run=runResultAgent,readWorkbooks=async()=>[],retainOutput=()=>{},onRecord=()=>{},cases=standardCases(),repeats=3,now=()=>Date.now(),caseHome=(_,__,home)=>home,previous=[],chartValidator}){
 if(cases.some(test=>test.chartSeries)&&typeof chartValidator?.convert!=='function')throw Error('evaluation_host_chart_required');
 const records=[...previous];
 const completed=new Set(records.map(r=>r.caseId+':'+r.repeat));
 for(const test of cases)for(let repeat=1;repeat<=repeats;repeat++){
  if(completed.has(test.id+':'+repeat))continue;
  const started=now();let authored,error,judgement,books=[];
  try{
   authored=await run(structuredClone(test.result),{question:test.question,requested_outputs:test.requestedOutputs,analysis_detail:'brief'},runtimeConfig,RESULT_TOOL_TIMEOUT_MS,undefined,
    {pluginHome:caseHome(test,repeat,pluginHome),numericVerification:true,queryOrigin:'current_query',evaluationTrace:true});
   books=test.excelRows?await readWorkbooks(authored.files||[]):[];
   judgement=grade(test,authored,books,chartValidator);
  }catch(e){error=e;}
  const audit=authored?.audit||error?.resultAgentAudit||{};
  const trace=safeEvaluationTrace(audit.evaluationTrace);
  // Persist before recording completion; storage failure must leave this attempt resumable.
  const outputFile=await retainOutput(test,repeat,{available:!!authored,markdown:authored?.markdown||'',workbooks:books,trace});
  const failedOrRetriedScripts=trace?.events.filter(event=>event.tool==='execute_script'
   &&(event.status==='failed'||event.retry)).length??null;
  const usage=audit.analysisHelperUsage;
  const integer=value=>Number.isSafeInteger(value)&&value>=0?value:null;
  const helperCallCount=usage?.status==='available'?Object.values(usage.functions||{}).filter(n=>Number.isSafeInteger(n)&&n>=0).reduce((a,b)=>a+b,0):null;
  const record={helperCallCount,failedOrRetriedScripts,scriptTracePartial:trace?.coverage!=='complete',outputFile:outputFile??null,caseId:test.id,category:test.category,repeat,succeeded:!!authored,elapsedMs:Math.max(0,now()-started),
   responseModel:typeof audit.responseModel==='string'&&/^[A-Za-z0-9_.:/-]{1,200}$/.test(audit.responseModel)?audit.responseModel:null,
   modelRounds:integer(audit.modelAttemptCount),scriptRuns:integer(audit.nativeCommandCount),omittedNumbers:integer(audit.numericOmittedCount),
   helperUsed:Object.values(usage?.functions||{}).some(n=>n>0)?true:usage?.status==='available'?false:null,
   ...(judgement||{passed:test.observation?null:false,...(test.observation?{observation:{handling:'analysis_failed'}}:{}),keyNumbersMatch:false,charts:null,excel:null,boundary:false}),
   errorCode:error?(/^result_agent_[a-z0-9_]{1,80}$/.test(error.message)?error.message:'evaluation_failed'):null};
  records.push(record);await onRecord(record,[...records]);
 }
 return {records,summary:summarize(records)};
}
