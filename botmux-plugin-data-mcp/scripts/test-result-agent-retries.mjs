import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createQuantitativeTaskRunner } from '../src/result-agent/quantitative-task.js';
import { combinedModelTrace } from '../src/result-agent/runtime.js';
import { createNativeHostTools } from '../src/result-agent/native-host-tools.js';
assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
const source = { manifest: { columns: ['synthetic'] }, rows: [{ synthetic: 11 * 7 + 3 }] };
const now = Date.now;
const retryCodes = ['result_agent_claude_protocol_invalid', 'result_agent_claude_inference_failed', 'result_agent_cli_snapshot_failed', 'result_agent_failed'];
try {
 for (const numericVerification of [false, true]) for (const code of retryCodes) {
  let calls = 0;
  const taskId = randomUUID(), deadlineMs = now() + 30000;
  const run = createQuantitativeTaskRunner({ taskOptions: { envelope: structuredClone(source), taskId, numericVerification, config: { deadlineMs } },
   checkTime() {}, combineAudit: combinedModelTrace,
   runTask: async options => {
    calls++; assert.deepEqual(options.envelope, source); assert.equal(options.config.deadlineMs, deadlineMs); assert.equal(options.taskId, taskId);
    if (calls === 1) {
     options.envelope.rows[0].synthetic = 'MUTATED_PRIVATE_DRAFT';
     throw Object.assign(new Error(code), { resultAgentAudit: { modelAttemptCount: 1, modelRepairCount: 0, inputHash: 'a'.repeat(64) } });
    }
    return { markdown: 'Synthetic final.', files: [], audit: { modelAttemptCount: 1, modelRepairCount: 0, inputHash: 'a'.repeat(64) } };
   } });
  let result;
  await assert.doesNotReject(async()=>{result=await run({});}, 'a transient processing failure must permit the next fresh attempt');
  assert.equal(calls, 2); assert.equal(result.audit.modelAttemptCount, 2); assert.equal(result.audit.modelRepairCount, 1);
  assert.deepEqual(result.audit.resultAttempts.map(row=>row.status), ['failed', 'succeeded']);
  assert.equal(result.audit.resultAttempts[0].errorCode, code);
  assert(!JSON.stringify(result.audit).includes('MUTATED_PRIVATE_DRAFT'));
 }
 for (const code of retryCodes) {
  let calls = 0, caught;
  const run = createQuantitativeTaskRunner({ taskOptions: { envelope: source, config: { deadlineMs: now() + 30000 } }, checkTime() {}, combineAudit: combinedModelTrace,
   runTask: async () => { calls++; throw Object.assign(new Error(code), { resultAgentAudit: { modelAttemptCount: 1 } }); } });
  try { await run({}); } catch(error) { caught=error; }
  assert.equal(calls, 3, 'processing failures stop after the initial attempt plus two retries'); assert.equal(caught.message, code);
  assert.equal(caught.resultAgentAudit.resultAttempts.length, 3); assert.equal(caught.resultAgentAudit.modelRepairCount, 2);
 }
 for (const code of ['result_agent_numeric_validation_failed', 'result_agent_numeric_verifier_failed', 'result_agent_result_incomplete',
   'result_agent_timeout', 'result_agent_cli_stopped', 'result_agent_parent_disconnected', 'direct_reply_failed']) {
  let calls=0;
  const run=createQuantitativeTaskRunner({taskOptions:{envelope:source,config:{deadlineMs:now()+30000}},checkTime(){},combineAudit:combinedModelTrace,
   runTask:async()=>{calls++;throw new Error(code);}});
  await assert.rejects(run({}),error=>error.message===code); assert.equal(calls,1,'numeric, incomplete, timeout, cancellation and delivery failures do not retry');
 }
 for (const effect of ['confirmed', 'in_flight']) {
  let calls=0,writes=0;
  const config={deadlineMs:now()+30000};
  const host=createNativeHostTools({binding:()=>({threadId:'synthetic-thread',turnId:'synthetic-turn'}),check(){},deadlineMs:config.deadlineMs,
   execute:async()=>{writes++;return {exitCode:0,stdout:'{}',effectsPossible:true};}});
  const run=createQuantitativeTaskRunner({taskOptions:{envelope:source,config},checkTime(){},combineAudit:combinedModelTrace,
   runTask:async()=>{calls++;
    const pending=host.handle({tool:'lark_cli',threadId:'synthetic-thread',turnId:'synthetic-turn',callId:'synthetic-write',arguments:{args:['base','+base-create','--name','Synthetic']}});
    if(effect==='confirmed'){await pending;await host.finish();}else {await Promise.resolve();}
    throw Object.assign(new Error('result_agent_claude_protocol_invalid'),{resultAgentAudit:host.audit()});
   }});
  await assert.rejects(run({}),/protocol_invalid/); assert.equal(calls,1,'external writes and in-flight writes must never replay');
  await host.finish(); assert.equal(writes,1);
 }
 for (const phase of ['low_time','expired','cancelled']) {
  let clock=1000000,calls=0;Date.now=()=>clock;
  const config={deadlineMs:clock+6000};
  const run=createQuantitativeTaskRunner({taskOptions:{envelope:source,config},combineAudit:combinedModelTrace,
   checkTime(){if(phase==='cancelled')throw new Error('result_agent_cli_stopped');},
   runTask:async()=>{calls++;clock+=phase==='expired'?6001:phase==='low_time'?1500:0;throw new Error('result_agent_claude_protocol_invalid');}});
  await assert.rejects(run({}));assert.equal(calls,1,'remaining absolute budget or cancellation prevents another attempt');Date.now=now;
 }
 console.log('result task retries: fresh frozen source, two-retry cap, per-attempt trace, external write/in-flight boundaries, delivery/numeric/incomplete exclusions and absolute deadline passed');
} finally { Date.now=now; }
