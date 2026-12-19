import {installFakeNativeCli} from './test-native-fixture.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { isSuccessfulEmptyResult, emptyResultMarkdown } from '../src/mcp/empty-result.js';
import { ResultStore } from '../src/mcp/result-store.js';
import {userFailureMarkdown} from '../src/mcp/user-failure-delivery.js';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeBotmux } from './test-botmux-fixture.mjs';
import { canonicalContext } from './test-result-context-fixture.mjs';

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const root = mkdtempSync(join(tmpdir(), 'data-mcp-delivery-'));
const pluginHome = join(root, 'plugin-home');
const hostEnvFile = join(root, 'host.env');
const missingConfigEnvFile = join(root, 'host-missing-config.env');
const botmuxLog = join(root, 'botmux.jsonl');
const sentinel = 'CONFIDENTIAL_BUSINESS_ROW_7319';
const modelOutput = '受控分析结果：合成记录。';
const observedModelInputs = [];
let modelSawSentinel = false;
let modelSawAuth = false;
let modelSawLimitEvidence = false;
let queryCount = 0;
let defaultReasonPlanConsumed = false;
let conditionalModelCalls = 0;
const conditionalSqlCalls = [];
let modelFailuresRemaining = 0;
let nativeTurnFailuresRemaining = 0;
let nativeRuns = 0;
let ungroundedResponsesRemaining = 0;

const runResult = {
  status: 'success', query_id: 'q_internal', row_count: 2,
  rows_before_limit_at_least: 2, truncated: false,
  effective_limit: 200, truncation_uncertain: true,
  user_limit_reached: false,
  user_limit_notice: '当前结果仅代表限定范围，不能用于全量汇总。',
  limit_notice: '查询结果达到或超出限制（上限 200 行）',
  limit_injected: true, limit_capped: false,
  columns: [{ name: 'stat_date' }, { name: 'amount' }, { name: 'secret' }],
  rows: [
    { stat_date: '2026-03-01', amount: 10, secret: sentinel },
    { stat_date: '2026-03-02', amount: 20, secret: sentinel },
  ],
  result_context: canonicalContext([
    { name: 'stat_date', type: 'Date' }, { name: 'amount', type: 'UInt64' }, { name: 'secret', type: 'String' },
  ]),
};

const dlcFailureResult = {
  status: 'error', result_class: 'policy_error', datasource: 'dlc',
  query_id: 'dlc-task-safe-1', error_code: 'query_failed', retryable: false,
  failure_stage: 'dlc_authorization', failure_action: 'DescribeTasks',
  diagnostic_source: 'wedata-tencent-workflow',
  diagnostic_case: 'PERM-002',
  diagnostic_summary: '运行身份缺少目标库 CREATE 权限，后续 SQL 尚未执行',
  suggested_action: '由有权限账号预建目标表并移除日常 DDL，或按审批流程补充目标库 CREATE 权限',
  upstream_secret: 'RAW_DLC_ERROR_MUST_NOT_LEAK',
};

const serviceServer = createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    queryCount += 1;
    let requestBody = {};
    try { requestBody = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* fixture */ }
    const planCodes = {qplan_error_used:'query_plan_already_consumed',
      qplan_error_expired:'query_plan_not_found_or_expired',qplan_error_mismatch:'query_plan_sql_mismatch'};
    if (Object.hasOwn(planCodes,requestBody.query_plan_id)) {
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({status:'validation_error',result_class:'policy_error',permission_scope:'query_plan',
        issues:[{code:planCodes[requestBody.query_plan_id],message:'SELECT private_synthetic_value FROM synthetic_secret'}],
        message:'SYNTHETIC_PRIVATE_PLAN_DETAIL',sql:requestBody.sql,query_plan_id:requestBody.query_plan_id,
        rows:[{private:'SYNTHETIC_PRIVATE_PLAN_ROW',amount:987654.32}]}));return;
    }
    if (requestBody.query_plan_id?.startsWith('qplan_silent_')) {
      if (requestBody.query_plan_id === 'qplan_silent_default_reason_once') {
        if (defaultReasonPlanConsumed) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'validation_error', result_class: 'policy_error',
            permission_scope: 'query_plan', issues: [{ code: 'query_plan_already_consumed' }] }));
          return;
        }
        defaultReasonPlanConsumed = true;
      }
      conditionalSqlCalls.push(requestBody);
      if (requestBody.query_plan_id === 'qplan_silent_transport') { res.writeHead(503); res.end('{}'); return; }
      let result;
      try {
        const rows = JSON.parse(execFileSync('python3', ['-c',
          'import sqlite3,json,sys\nc=sqlite3.connect(":memory:"); c.row_factory=sqlite3.Row\nprint(json.dumps([dict(r) for r in c.execute(sys.stdin.read())]))'],
          { input: requestBody.sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }));
        result = { status: 'success', query_id: 'synthetic_conditional_query', row_count: rows.length, rows,
          columns: [{ name: 'amount', type: 'UInt64' }], truncated: false,
          result_context: canonicalContext([{ name: 'amount', type: 'UInt64' }]) };
      } catch { result = { status: 'error', row_count: 0, rows: [], error_code: 'query_failed', message: 'SYNTHETIC_PRIVATE_FAILURE' }; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result)); return;
    }
    const classifiedFailures = {
      qplan_sql_diagnostic: {error_code:'ck_47',result_class:'ck_query_error',quality_warnings:['Unknown identifier PRIVATE_FIELD in db.orders']},
      qplan_permission_diagnostic: {error_code:'permission_denied',issues:[{message:'SELECT denied on private_db.orders'}]},
      qplan_timeout_diagnostic: {error_code:'query_timeout',message:'PRIVATE_TIMEOUT_DETAIL'},
    };
    if(classifiedFailures[requestBody.query_plan_id]) {
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({status:'error',...classifiedFailures[requestBody.query_plan_id]}));return;
    }
    if (['qplan_throwif_true', 'qplan_divzero_true', 'qplan_transport_failure'].includes(requestBody.query_plan_id)) {
      res.writeHead(requestBody.query_plan_id === 'qplan_transport_failure' ? 503 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', message: 'PRIVATE_CONDITION_TRUE', error_code: 'query_failed' }));
      return;
    }
    const responseBody = requestBody.query_plan_id === 'qplan_dlc_failure'
      ? dlcFailureResult : runResult;
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'req_delivery_fixture' });
    res.end(JSON.stringify(responseBody));
  });
});
await new Promise(resolve => serviceServer.listen(0, '127.0.0.1', resolve));
const serviceAddress = serviceServer.address();
if (!serviceAddress || typeof serviceAddress === 'string') throw new Error('service fixture did not bind');

const modelServer = createServer((req, res) => {
  conditionalModelCalls++;
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    if (modelFailuresRemaining > 0) {
      modelFailuresRemaining -= 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'synthetic provider failure' }));
      return;
    }
    const body = Buffer.concat(chunks).toString('utf8');
    if(req.url==='/tokenize'){modelSawAuth=req.headers.authorization==='Bearer internal-test-key';res.end(JSON.stringify({count:100,max_model_len:262144}));return;}
    nativeRuns++;
    if(nativeTurnFailuresRemaining>0){nativeTurnFailuresRemaining--;res.writeHead(503,{'content-type':'application/json'});res.end('{"error":"PRIVATE_NATIVE_FAILURE_DETAIL"}');return;}
    modelSawSentinel = body.includes(sentinel);
    const internalResult = JSON.parse(body);
    observedModelInputs.push({question:internalResult.user_request,manifest:internalResult.result_manifest});
    const manifest=internalResult.result_manifest || {};
    modelSawLimitEvidence = manifest.truncation_uncertain === true && manifest.user_limit_reached === false
      && manifest.user_limit_notice === '当前结果仅代表限定范围，不能用于全量汇总。'
      && manifest.limit_notice === '查询结果达到或超出限制（上限 200 行）';
    let markdown='# 合成结果\n\namount（合计）：30\n\n当前结果仅代表限定范围，不能用于全量汇总。';
    if(ungroundedResponsesRemaining>0){ungroundedResponsesRemaining--;markdown+='\n\n假设未来可能达到 999999，需进一步验证。';}
    if(internalResult.requested_outputs.includes('chart'))markdown+='\n```vega-lite\n'+JSON.stringify({data:{values:[{date:'2026-03-01',amount:10},{date:'2026-03-02',amount:20}]},mark:'line',encoding:{x:{field:'date',type:'nominal'},y:{field:'amount',type:'quantitative'}}})+'\n```';
    res.writeHead(200, {'content-type':'application/json'});res.end(JSON.stringify({markdown}));
  });
});
await new Promise(resolve => modelServer.listen(0, '127.0.0.1', resolve));
const modelAddress = modelServer.address();
if (!modelAddress || typeof modelAddress === 'string') throw new Error('model fixture did not bind');
writeFileSync(hostEnvFile, [
  `DATA_MCP_RESULT_MODEL_ENDPOINT=http://127.0.0.1:${modelAddress.port}/v1/chat/completions`,
  'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1',
  'DATA_MCP_RESULT_MODEL=internal-test-model',
  `DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=http://127.0.0.1:${modelAddress.port}/tokenize`,
  `DATA_MCP_RESULT_CLI_BIN=${installFakeNativeCli(root,`http://127.0.0.1:${modelAddress.port}/controller`)}`,
  'DATA_MCP_RESULT_MODEL_API_KEY=internal-test-key',
  'DATA_MCP_RESULT_BINDING_HMAC_KEY=0123456789abcdef0123456789abcdef',
].join('\n') + '\n', { mode: 0o600 });
writeFileSync(missingConfigEnvFile, [
  'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1',
  'DATA_MCP_RESULT_MODEL_API_KEY=internal-test-key',
  'DATA_MCP_RESULT_BINDING_HMAC_KEY=0123456789abcdef0123456789abcdef',
].join('\n') + '\n', { mode: 0o600 });

const fake = installFakeBotmux(root);
function runPlugin(requests, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [extraEnv.DATA_MCP_TEST_SERVER_ENTRY || process.env.DATA_MCP_TEST_SERVER_ENTRY || join(pluginRoot, 'dist', 'mcp', 'server.js')], {
      cwd: pluginRoot,
      env: fake.env({
        BOTMUX_SESSION_ID: 'session_result_delivery_test',
        BOTMUX_PLUGIN_HOME: pluginHome,
        DATA_MCP_SERVICE_SOCKET_PATH: 'disabled',
        DATA_MCP_RUN_QUERY_ENDPOINT: `http://127.0.0.1:${serviceAddress.port}/agent/run-query`,
        DATA_MCP_ENV_FILE: hostEnvFile,
        FAKE_BOTMUX_LOG: botmuxLog,
        ...extraEnv,
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) reject(new Error(`plugin exited ${code}: ${stderr}`));
      else {
        assert(!stderr.includes(sentinel));
        assert(!stderr.includes('PRIVATE_NATIVE_FAILURE_DETAIL'));
        resolve(stdout.trim().split('\n').filter(Boolean).map(JSON.parse));
      }
    });
    child.stdin.end(requests.map((request, index) => JSON.stringify({
      jsonrpc: '2.0', id: index + 1, method: request.method || 'tools/call', params: request.method ? request.params : request,
    })).join('\n') + '\n');
  });
}

const caller = {
  requestUserOpenId: 'ou_test', requestUserUnionId: 'on_test',
  requestLarkAppId: 'cli_synthetic', senderType: 'user', turnId: 'om_delivery',
};
const rejectedHost = await runPlugin([
  { name: 'deliver_query_result_for_user', arguments: { sql: 'SELECT amount FROM fixture', query_plan_id: 'unsupported-host' },
    _meta: { botmuxTrustedCaller: caller } },
  { name: 'continue_query_result_for_user', arguments: {}, _meta: { botmuxTrustedCaller: caller } },
  { name: 'get_query_delivery_status_for_user', arguments: {}, _meta: { botmuxTrustedCaller: caller } },
], { DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only' });
assert.equal(queryCount, 0, 'unsupported protected host must reject before SQL access');
assert.equal(rejectedHost.length, 3);
for (const response of rejectedHost) {
  const { message, ...receipt } = JSON.parse(response.result.content[0].text);
  assert.equal(typeof message, 'string');
  assert.deepEqual(receipt, { status: 'failed', error_code: 'protected_result_host_required' });
  assert.equal(response.result._meta, undefined);
}
const responses = await runPlugin([
  {
    name: 'deliver_query_result_for_user',
    arguments: {
      sql: 'SELECT amount FROM fixture', datasource: 'tchouse-c',
      query_plan_id: 'qplan_internal', requested_outputs: ['analysis'], question: '汇总', analysis_detail: 'brief', queryOrigin: 'stored_result',
    },
    _meta: { botmuxTrustedCaller: caller },
  },
  {
    name: 'deliver_query_result_for_user',
    arguments: {
      sql: 'SELECT amount FROM fixture', datasource: 'tchouse-c',
      query_plan_id: 'qplan_artifacts',
      requested_outputs: ['excel', 'chart', 'pdf', 'document'],
      question: '生成 Excel、图表、PDF 和文档',
    },
    _meta: {
      botmuxTrustedCaller: {
        ...caller,
        requestUserOpenId: 'ou_test_artifacts',
        requestUserUnionId: 'on_test_artifacts',
        turnId: 'om_excel',
      },
    },
  },
  {
    name: 'run_query_for_user',
    arguments: { sql: 'SELECT amount FROM fixture', query_plan_id: 'raw' },
    _meta: { botmuxTrustedCaller: caller },
  },
]);
const byId = new Map(responses.map(response => [response.id, response]));
const toolPayload = response => JSON.parse(response?.result?.content?.[0]?.text || '{}');
const botmuxRecords = () => readFileSync(botmuxLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const latestSend = () => botmuxRecords().filter(row => row.args[0] === 'send').at(-1);
const analysisVisible = JSON.stringify(byId.get(1)?.result ?? {});
if (toolPayload(byId.get(1)).status !== 'delivered') {
  throw new Error('analysis was not directly delivered');
}
for (const forbidden of [sentinel, modelOutput, root]) {
  if (analysisVisible.includes(forbidden)) throw new Error(`calling model saw protected value: ${forbidden}`);
}
const excelVisible = JSON.stringify(byId.get(2)?.result ?? {});
if (toolPayload(byId.get(2)).attachmentCount !== 3
  || excelVisible.includes('.xlsx') || excelVisible.includes(root)
  || excelVisible.includes(sentinel)) {
  throw new Error('multi-artifact receipt was unsafe or incomplete');
}
if (!JSON.stringify(byId.get(3)).includes('isolated_delivery_required')) {
  throw new Error('raw query path was not isolated');
}
if (!modelSawSentinel || !modelSawAuth || !modelSawLimitEvidence) {
  throw new Error('internal result model did not receive the protected result, credential, and limit evidence');
}
if (queryCount !== 2) throw new Error(`each delivery must query exactly once; got ${queryCount} queries for 2 deliveries`);
const freshExecutionFact='数据执行事实：本次已由数据服务实际执行查询；当前处理的是这次查询的返回结果。';
const storedExecutionFact='数据执行事实：本次续分析使用已保存结果，未为这次续分析重新执行查询。';
assert.equal(observedModelInputs.length,2);
for(const input of observedModelInputs) {
  assert(input.question.includes(freshExecutionFact));
  assert(!input.question.includes(storedExecutionFact));
  assert.equal(input.manifest.context.provenance,'data_mcp_validated_query_plan');
}

const statusReads = await runPlugin([
  { name: 'get_query_delivery_status_for_user', arguments: {}, _meta: { botmuxTrustedCaller: caller } },
  { name: 'get_query_delivery_status_for_user', arguments: {}, _meta: { botmuxTrustedCaller: { ...caller, requestUserUnionId: 'on_other' } } },
  { name: 'get_query_delivery_status_for_user', arguments: {}, _meta: { botmuxTrustedCaller: { ...caller, senderType: 'bot' } } },
]);
const status = toolPayload(statusReads[0]);
if (status.status !== 'delivered' || status.messageId !== toolPayload(byId.get(1)).messageId
  || status.deliveryId !== toolPayload(byId.get(1)).deliveryId) throw new Error('receipt status did not survive process restart');
if (toolPayload(statusReads[1]).status !== 'no_active_result'
  || toolPayload(statusReads[2]).status !== 'delivery_status_unavailable') throw new Error('receipt status crossed trusted identity boundary');
if ([sentinel, modelOutput, root, 'amount'].some(value => JSON.stringify(statusReads).includes(value))) {
  throw new Error('receipt status leaked business result or local paths');
}
if (queryCount !== 2) throw new Error('delivery status must not execute SQL');
const noBindingEnv = join(root, 'no-binding.env');
writeFileSync(noBindingEnv, readFileSync(hostEnvFile, 'utf8').replace(/^DATA_MCP_RESULT_BINDING_HMAC_KEY=.*\n/gm, ''), { mode: 0o600 });
const unbound = await runPlugin([{
  name: 'deliver_query_result_for_user', arguments: { sql: 'SELECT amount FROM fixture', query_plan_id: 'must_not_run', question: 'must fail closed', requested_outputs: ['analysis'] },
  _meta: { botmuxTrustedCaller: caller },
}], { DATA_MCP_ENV_FILE: noBindingEnv });
if (toolPayload(unbound[0]).status !== 'result_binding_unavailable' || queryCount !== 2) {
  throw new Error('missing result binding must stop before executing SQL');
}
const preserved = await runPlugin([{ name: 'get_query_delivery_status_for_user', arguments: {}, _meta: { botmuxTrustedCaller: caller } }]);
if (toolPayload(preserved[0]).deliveryId !== status.deliveryId) throw new Error('binding failure must not clear another active result');
const initialBotmuxRecords = botmuxRecords();
if (!initialBotmuxRecords.some(row => row.content?.includes('amount（合计）') && row.content.includes('30'))) {
  throw new Error('source-bound analysis was not sent to Feishu');
}
const fileRecord = initialBotmuxRecords.find(row => row.args[0] === 'send' && row.args.filter(arg => arg === '--files').length === 3);
if (!fileRecord?.content.includes('```vega-lite')) {
  throw new Error('Agent artifacts were not sent to Feishu together');
}
if (!initialBotmuxRecords.some(row => row.content?.includes('不能用于全量汇总'))) {
  throw new Error('Excel direct delivery lost the user LIMIT advisory');
}
const stagedPaths = fileRecord.args.flatMap((arg, index) => arg === '--files' ? [fileRecord.args[index + 1]] : []);
if (stagedPaths.some(existsSync)) throw new Error('staged Agent artifact was not removed after delivery');

const dlcFailure = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT count(*) FROM fixture', datasource: 'tchouse-c',
    query_plan_id: 'qplan_dlc_failure', output_mode: 'analysis', question: '查询数据量',
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'om_dlc_failure' } },
}]);
const dlcFailureVisible = JSON.stringify(dlcFailure[0].result ?? {});
if (toolPayload(dlcFailure[0]).status !== 'delivered' || dlcFailureVisible.includes('RAW_DLC_ERROR_MUST_NOT_LEAK')) {
  throw new Error('DLC failure was not safely delivered');
}
const dlcFailureCard = latestSend()?.content || '';
if (!dlcFailureCard.includes('PERM-002')
  || !dlcFailureCard.includes('DescribeTasks')
  || !dlcFailureCard.includes('dlc-task-safe-1')
  || dlcFailureCard.includes('RAW_DLC_ERROR_MUST_NOT_LEAK')) {
  throw new Error('DLC failure card lost its safe WeData diagnosis or leaked upstream detail');
}

const rejected = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'rejected', output_mode: 'analysis',
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'schedule:task:turn', callerSource: 'schedule_creator', taskId: 'task' } },
}]);
if (!JSON.stringify(rejected[0]).includes('direct_reply_identity_rejected')) {
  throw new Error('synthetic scheduled turn was not rejected for direct reply');
}

const transportFailure = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'failed-send', output_mode: 'analysis',
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'om_failed' } },
}], { FAKE_BOTMUX_FAIL: 'send' });
const failedVisible = JSON.stringify(transportFailure[0].result?.content ?? {});
if (!failedVisible.includes('direct_reply_transport_failed')
  || failedVisible.includes(modelOutput) || failedVisible.includes(sentinel)) {
  throw new Error('transport failure did not return a fixed, redacted error');
}
const failedFiles = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'failed-files',
    requested_outputs: ['excel', 'chart', 'pdf', 'document'],
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'om_failed_files' } },
}], { FAKE_BOTMUX_FAIL: 'file' });
if (toolPayload(failedFiles[0]).error_code !== 'direct_reply_attachment_failed') {
  throw new Error('file transport failure did not fail closed');
}
const failedFileRecord = botmuxRecords().filter(row => row.args[0] === 'send' && row.args.includes('om_failed_files')).at(-1);
const retainedPaths = failedFileRecord.args.flatMap((arg, index) => arg === '--files' ? [failedFileRecord.args[index + 1]] : []);
if (retainedPaths.length !== 3 || retainedPaths.some(path => !existsSync(path))) {
  throw new Error('failed delivery artifacts must survive process shutdown for bounded recovery');
}

modelFailuresRemaining = 1;
const agentFailure = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'failed-agent',
    output_mode: 'analysis', question: '触发受控模型故障',
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'om_agent_failed' } },
}]);
const agentFailureVisible = JSON.stringify(agentFailure[0].result?.content ?? {});
if (toolPayload(agentFailure[0]).status !== 'delivered'
  || agentFailureVisible.includes('synthetic provider failure')
  || agentFailureVisible.includes(sentinel)) {
  throw new Error('result Agent failure did not produce a safe direct reply');
}
const analysisFallbackCard = latestSend()?.content || '';
if (!analysisFallbackCard.includes('result_agent_http_503')
  || analysisFallbackCard.includes(sentinel)
  || !analysisFallbackCard.includes('没有可用的业务分析')
  || !analysisFallbackCard.includes('**数据口径**：')) {
  throw new Error('analysis model failure hid the successful trusted query result: '+analysisFallbackCard);
}

ungroundedResponsesRemaining = 1;
const redactedAnalysis = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'redacted-analysis',
    output_mode: 'analysis', question: '验证自由推算与情景分析',
  },
  _meta: {
    botmuxTrustedCaller: {
      ...caller,
      requestUserOpenId: 'ou_test_redacted',
      requestUserUnionId: 'on_test_redacted',
      turnId: 'om_redacted',
    },
  },
}]);
if (toolPayload(redactedAnalysis[0]).status !== 'delivered'
  || !latestSend()?.content?.includes('999999')
  || !latestSend()?.content?.includes('amount（合计）')) {
  throw new Error('free scenario analysis was censored or lost optional source evidence');
}

modelFailuresRemaining = 1;
const nonFallbackAgentFailure = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'failed-agent-artifact',
    requested_outputs: ['excel'], question: '生成 Excel',
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'om_agent_artifact_failed' } },
}], { DATA_MCP_RESULT_MODEL_MAX_ATTEMPTS: '1' });
if (toolPayload(nonFallbackAgentFailure[0]).status !== 'delivered') {
  throw new Error('non-fallback result Agent failure was not directly delivered');
}
const modelFailureCard = latestSend()?.content || '';
if (!modelFailureCard.includes('result_agent_http_503')
  || !modelFailureCard.includes('failed-agent-artifact')
  || modelFailureCard.includes(sentinel)) {
  throw new Error('result Agent failure card was not actionable and redacted');
}

const missingConfig = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'missing-config',
    output_mode: 'analysis', question: '验证配置缺失降级',
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'om_missing_config' } },
}], { DATA_MCP_ENV_FILE: missingConfigEnvFile });
if (toolPayload(missingConfig[0]).status !== 'delivered') {
  throw new Error('missing result configuration did not return a safe direct reply');
}
const auditRows = readFileSync(join(pluginHome, 'active-results-v1', 'audit.jsonl'), 'utf8')
  .trim().split('\n').filter(Boolean).map(JSON.parse);
// Fake CLI transport does not expose provider usage. Preserve unknown counts;
// retain fixed status/query correlation and the no-business-values audit fence.
if (!auditRows.some(row=>row.status==='result_agent_http_503' && row.error_code==='result_agent_http_503' && row.query_id==='q_internal'))throw new Error('provider failure audit lost its safe status');
if (!auditRows.some(row=>row.status==='result_agent_not_configured' && row.action==='model_config' && row.error_code==='result_agent_not_configured'))throw new Error('missing configuration audit lost its safe category');
if (!auditRows.some(row=>row.status==='result_agent_succeeded' && row.model_id==='internal-test-model' && row.prompt_template_version==='result-agent-native-cli-v1' && row.input_row_count===2 && row.execution_strategy==='direct'))throw new Error('native success audit lost its safe trace');
if ([sentinel,'internal-test-key',root].some(value=>JSON.stringify(auditRows).includes(value)))throw new Error('safe audit leaked a protected value');
if (!latestSend()?.content?.includes('result_agent_not_configured')
  || JSON.stringify(missingConfig[0]).includes('CONFIDENTIAL_BUSINESS_ROW_7319')) {
  throw new Error('missing-config reply did not explain the safe error or exposed raw rows');
}

modelFailuresRemaining = 0; ungroundedResponsesRemaining = 0;
const protectedCaller = { ...caller, requestUserUnionId: 'on_host_protected', turnId: 'om_host_protected',
  hostCapabilities: ['result_delivery_v1', 'result_delivery_receipt_only_v1'] };
const sendsBeforeHost = botmuxRecords().length;
const protectedReplies = await runPlugin([{
  name: 'deliver_query_result_for_user', arguments: { sql: 'SELECT amount FROM fixture', query_plan_id: 'protected-host-plan',
    requested_outputs: ['analysis', 'excel', 'chart'], question: 'return the synthetic analysis and file' },
  _meta: { botmuxTrustedCaller: protectedCaller },
}], { DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only', BOTMUX_PLUGIN_ID: 'data-mcp-test-clone' });
const envelope = protectedReplies[0]?.result?._meta?.botmuxHostDelivery;
if (envelope?.readPolicy !== 'receipt-only' || envelope.schemaVersion !== 1 || !envelope.markdown
  || !envelope.files?.some(file => file.path.endsWith('.xlsx'))) throw new Error('protected result did not enter host protocol: ' + JSON.stringify({ status: toolPayload(protectedReplies[0]).status, error_code: toolPayload(protectedReplies[0]).error_code, envelope: !!envelope, files: envelope?.files?.length }));
if (botmuxRecords().length !== sendsBeforeHost) throw new Error('protected handoff spawned legacy observe/send');
if (JSON.stringify(protectedReplies[0].result.content).includes(modelOutput)
  || JSON.stringify(protectedReplies[0].result.content).includes(sentinel)) throw new Error('MCP public content exposed private result');
if (envelope.files.some(file => !existsSync(file.path))) throw new Error('plugin deleted files before host custody transfer');
const hostStatus = toolPayload((await runPlugin([{ name: 'get_query_delivery_status_for_user', arguments: {},
  _meta: { botmuxTrustedCaller: protectedCaller } }], { DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only', BOTMUX_PLUGIN_ID: 'data-mcp-test-clone' }))[0]);
assert.deepEqual(hostStatus, { status: 'submitted' });
const queriesBeforeOriginFollowup=queryCount,inputsBeforeOriginFollowup=observedModelInputs.length;
const protectedContinuation = await runPlugin([{
  name: 'continue_query_result_for_user', arguments: { requested_outputs: ['analysis'], question: 'synthetic follow-up', queryOrigin: 'current_query' },
  _meta: { botmuxTrustedCaller: { ...protectedCaller, turnId: 'om_host_continuation' } },
}], { DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only' });
const continuedEnvelope = protectedContinuation[0]?.result?._meta?.botmuxHostDelivery;
assert(continuedEnvelope?.markdown);
assert.deepEqual(toolPayload(protectedContinuation[0]), { status: 'submitted' });
assert.equal(queryCount,queriesBeforeOriginFollowup,'continuation must not issue another SQL query');
assert.equal(observedModelInputs.length,inputsBeforeOriginFollowup+1);
assert(observedModelInputs.at(-1).question.includes(storedExecutionFact));
assert(!observedModelInputs.at(-1).question.includes(freshExecutionFact));
assert(observedModelInputs.at(-1).question.includes('synthetic follow-up'));
for(const response of [protectedReplies[0],protectedContinuation[0]])
  assert(!JSON.stringify(response.result.content).includes('数据执行事实'));

nativeTurnFailuresRemaining=1;
const failedNativeCaller={...protectedCaller,turnId:'om_native_start_failure'};
const nativeFailure=await runPlugin([{name:'deliver_query_result_for_user',arguments:{sql:'SELECT amount FROM fixture',query_plan_id:'native-failure',requested_outputs:['analysis']},_meta:{botmuxTrustedCaller:failedNativeCaller}}],{DATA_MCP_RESULT_DELIVERY_READ_POLICY:'receipt-only',BOTMUX_PLUGIN_ID:'data-mcp-test-clone'});
const failureState=toolPayload((await runPlugin([{name:'get_query_delivery_status_for_user',arguments:{},_meta:{botmuxTrustedCaller:failedNativeCaller}}],{DATA_MCP_RESULT_DELIVERY_READ_POLICY:'receipt-only',BOTMUX_PLUGIN_ID:'data-mcp-test-clone'}))[0]);
assert.deepEqual(failureState,{status:'submitted'});
assert.deepEqual(nativeFailure[0].result.content,protectedReplies[0].result.content);
assert.equal(nativeFailure[0].result._meta.botmuxHostDelivery.readPolicy,'receipt-only');
assert(!JSON.stringify(nativeFailure[0].result.content).includes('PRIVATE_NATIVE_FAILURE_DETAIL'));
for(const [plan,category,detail] of [
  ['qplan_sql_diagnostic','sql_error','Unknown identifier PRIVATE_FIELD in db.orders'],
  ['qplan_permission_diagnostic','permission_denied','SELECT denied on private_db.orders'],
  ['qplan_timeout_diagnostic','timeout','PRIVATE_TIMEOUT_DETAIL'],
]) {
  const replies=await runPlugin([{name:'deliver_query_result_for_user',arguments:{sql:'SELECT amount FROM fixture',query_plan_id:plan},
    _meta:{botmuxTrustedCaller:{...protectedCaller,turnId:`om_${plan}`}}}],{DATA_MCP_RESULT_DELIVERY_READ_POLICY:'receipt-only'});
  assert.equal(JSON.stringify(replies[0].result.content),JSON.stringify(protectedReplies[0].result.content));
  const card=replies[0].result._meta.botmuxHostDelivery;
  assert.equal(card.readPolicy,'receipt-only');assert(card.markdown.includes(category));assert(card.markdown.includes(detail));
  assert(!JSON.stringify(replies[0].result.content).includes(detail));
}
for (const [query_plan_id, sql] of [
  ['qplan_throwif_true', 'SELECT throwIf(sum(amount) > 1000000) FROM fixture'],
  ['qplan_divzero_true', 'SELECT 1 / (SELECT sum(amount) FROM fixture)'],
  ['qplan_transport_failure', 'SELECT amount FROM fixture'],
]) {
  const replies = await runPlugin([{ name: 'deliver_query_result_for_user',
    arguments: { sql, query_plan_id },
    _meta: { botmuxTrustedCaller: { ...protectedCaller, turnId: `om_${query_plan_id}` } },
  }], { DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only' });
  assert.equal(JSON.stringify(replies[0].result.content), JSON.stringify(protectedReplies[0].result.content));
  assert.equal(replies[0].result._meta.botmuxHostDelivery.readPolicy, 'receipt-only');
  if(query_plan_id==='qplan_transport_failure')assert(replies[0].result._meta.botmuxHostDelivery.markdown.includes('HTTP 503'));
  else assert(replies[0].result._meta.botmuxHostDelivery.markdown.includes('PRIVATE_CONDITION_TRUE'));
  assert(!JSON.stringify(replies[0].result.content).includes('PRIVATE_CONDITION_TRUE'));
}

// Independently constructed values; SQLite evaluates the reminder condition.
const conditionalSql = threshold => `WITH sample(value) AS (VALUES (7), (11), (17)) SELECT SUM(value) AS amount FROM sample HAVING SUM(value) > ${threshold}`;
const scheduledCaller = { ...protectedCaller, callerSource: 'schedule_creator', taskId: 'synthetic_task',
  turnId: 'schedule:synthetic_task:00000000-0000-4000-8000-000000000001' };
const conditionalCall = (args, caller = scheduledCaller, policy = 'receipt-only') => runPlugin([{
  name: 'deliver_query_result_for_user', arguments: { sql: conditionalSql(50), query_plan_id: 'qplan_silent_empty', question: 'Synthetic conditional reminder.', empty_result_reason: '合成条件未匹配', ...args },
  _meta: { botmuxTrustedCaller: caller },
}], { DATA_MCP_RESULT_DELIVERY_READ_POLICY: policy });
const sendsBeforeEmpty = botmuxRecords().length, queriesBeforeEmpty = queryCount, modelBeforeEmpty = conditionalModelCalls;
const emptyReply = (await conditionalCall({}))[0].result;
assert.deepEqual(JSON.parse(emptyReply.content[0].text), { status: 'submitted' });
assert.equal(emptyReply._meta.botmuxHostDelivery.markdown, '本轮已查询，结果为空；原因：合成条件未匹配');
assert.deepEqual(Object.keys(emptyReply._meta), ['botmuxHostDelivery']);
assert.equal(queryCount, queriesBeforeEmpty + 1); assert.equal(conditionalModelCalls, modelBeforeEmpty);
assert.equal(botmuxRecords().length, sendsBeforeEmpty);
assert.equal(conditionalSqlCalls.at(-1).sql, conditionalSql(50));
assert.equal(conditionalSqlCalls.at(-1).caller_source, 'schedule_creator');
assert.equal(conditionalSqlCalls.at(-1).request_user_union_id, scheduledCaller.requestUserUnionId);
const emptyAudit = readFileSync(join(pluginHome, 'active-results-v1', 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  .findLast(row => row.status === 'empty_result_notice_requested');
assert.equal(emptyAudit.input_row_count, 0); assert.equal(emptyAudit.query_id, 'synthetic_conditional_query');
assert(!JSON.stringify(emptyAudit).includes(conditionalSql(50)));
const emptyStore = new ResultStore({ pluginHome, secret: '0123456789abcdef0123456789abcdef' });
const emptyBinding = emptyStore.read({ appId: scheduledCaller.requestLarkAppId,
  unionId: scheduledCaller.requestUserUnionId, sessionId: 'session_result_delivery_test' });
assert.equal(emptyBinding.status, 'active', 'empty completion retains a generation anchor rather than deleting a concurrently replaceable path');
assert(!emptyBinding.record.payload?.result); assert(!emptyBinding.record.payload?.query, 'empty anchor contains no reusable SQL or data');
const matched = (await conditionalCall({ sql: conditionalSql(20) }))[0].result;
assert.deepEqual(Object.keys(matched._meta), ['botmuxHostDelivery']);
assert.equal(queryCount, queriesBeforeEmpty + 2); assert.equal(botmuxRecords().length, sendsBeforeEmpty);
for (const empty_result_reason of [undefined, '', '  ', { untrusted: 'SYNTHETIC_PRIVATE_FAILURE' }]) {
  const beforeQueries = queryCount;
  const reply = (await conditionalCall({ empty_result_reason }))[0].result;
  assert.equal(queryCount, beforeQueries + 1, 'missing/blank reasons must still execute the query');
  assert.equal(reply._meta.botmuxHostDelivery.markdown, '本轮已查询，结果为空；原因：查询条件未匹配到记录');
  assert.deepEqual(Object.keys(reply._meta), ['botmuxHostDelivery']);
}
for (const empty_result_reason of [undefined, '', '  ']) {
  const beforeQueries = queryCount;
  const reply = (await conditionalCall({ sql: conditionalSql(20), empty_result_reason }))[0].result;
  assert.equal(queryCount, beforeQueries + 1);
  assert(reply._meta.botmuxHostDelivery.markdown.includes('amount（合计）：30'));
  assert(!reply._meta.botmuxHostDelivery.markdown.includes('结果为空'));
}
// Independent one-use service fixture: omitted reason must not bypass normal
// query execution/consumption or silently substitute a new plan on a repeat.
const missingReasonOnce = { query_plan_id: 'qplan_silent_default_reason_once', empty_result_reason: undefined };
const onceReply = (await conditionalCall(missingReasonOnce))[0].result;
assert.equal(onceReply._meta.botmuxHostDelivery.markdown, '本轮已查询，结果为空；原因：查询条件未匹配到记录');
assert.equal(defaultReasonPlanConsumed, true);
const repeatReply = (await conditionalCall(missingReasonOnce))[0].result;
assert(repeatReply._meta.botmuxHostDelivery.markdown.includes('查询计划编号已使用'));
for (const args of [{ sql: 'SELECT missing_synthetic_value' }, { query_plan_id: 'qplan_silent_transport' }, { sql: 'SELECT 0 AS amount' }]) {
  const reply = (await conditionalCall(args))[0].result;
  assert(reply._meta.botmuxHostDelivery, 'query failure or one scalar-zero row must not become empty');
  assert.deepEqual(Object.keys(reply._meta), ['botmuxHostDelivery']);
  assert(!JSON.stringify(reply.content).includes('SYNTHETIC_PRIVATE_FAILURE'));
}
const sendsBeforeLegacyEmpty = botmuxRecords().filter(row => row.args[0] === 'send').length;
const legacyEmpty = (await conditionalCall({}, { ...caller, turnId: 'om_synthetic_empty' }, 'legacy'))[0];
assert.equal(toolPayload(legacyEmpty).status, 'delivered');
assert.equal(toolPayload(legacyEmpty).delivered, true);
assert.equal(botmuxRecords().filter(row => row.args[0] === 'send').length, sendsBeforeLegacyEmpty + 1);
assert.equal(latestSend().content, '本轮已查询，结果为空；原因：合成条件未匹配');
const scopedEmptyReason='按合成样本的 value 字段求和统计，未超过预设阈值 50';
const scopedNotice='本轮已查询，结果为空；原因：'+scopedEmptyReason;
const scopedBeforeQuery=queryCount,scopedBeforeModel=conditionalModelCalls;
const scopedReply=(await conditionalCall({empty_result_reason:scopedEmptyReason}))[0].result;
assert.equal(scopedReply._meta.botmuxHostDelivery.markdown,scopedNotice);
assert.deepEqual(JSON.parse(scopedReply.content[0].text),{status:'submitted'});
assert(!JSON.stringify(scopedReply.content).includes(scopedEmptyReason));
assert.equal(queryCount,scopedBeforeQuery+1);assert.equal(conditionalModelCalls,scopedBeforeModel);
const scopedBeforeSend=botmuxRecords().filter(row=>row.args[0]==='send').length;
await conditionalCall({empty_result_reason:scopedEmptyReason},{...caller,turnId:'om_scoped_empty'},'legacy');
assert.equal(botmuxRecords().filter(row=>row.args[0]==='send').length,scopedBeforeSend+1);
assert.equal(latestSend().content,scopedNotice);

for (const result of [
  { status: 'error', row_count: 0, rows: [] }, { status: 'success', row_count: 0 },
  { status: 'success', row_count: 0, rows: [{ amount: 0 }] },
  { status: 'success', row_count: 1, rows: [] },
  { status: 'success', row_count: 0, rows: [], data: [{ amount: 0 }] },
]) assert.equal(isSuccessfulEmptyResult(result), false);
assert(isSuccessfulEmptyResult({ status: 'success', row_count: 0, data: [] }));
assert.equal(emptyResultMarkdown('  合成条件\n未匹配  '), '本轮已查询，结果为空；原因：合成条件 未匹配');
assert.equal(emptyResultMarkdown('x'.repeat(600)), '本轮已查询，结果为空；原因：' + 'x'.repeat(500));
assert(!emptyResultMarkdown('[synthetic](https://example.invalid)\n|table|').includes('\n'));
assert(emptyResultMarkdown('**synthetic**').includes('\\*\\*synthetic\\*\\*'));

const listedTools=(await runPlugin([{method:'tools/list',params:{}}]))[0].result.tools;
const exposedDelivery=listedTools.find(tool=>tool.name==='deliver_query_result_for_user');
for (const name of ['deliver_query_result_for_user', 'continue_query_result_for_user']) {
  assert.match(listedTools.find(tool=>tool.name===name).inputSchema.properties.requested_outputs.description,
    /Only include chart when the user explicitly requests charts in their own words; do not add chart on your own\./u,
    'actual tool schema must reserve chart for an explicit user request');
}
assert(exposedDelivery.inputSchema.required.includes('empty_result_reason'));
assert(exposedDelivery.description.includes('freshly returned'));
assert(exposedDelivery.description.includes('current turn'));
assert(exposedDelivery.description.includes('previous turn'));
// Contract assertions use the actual tools/list response, not source/doc text.
for(const instruction of ['must supply empty_result_reason','if none was provided',
  'one short counting/scope sentence','not SQL text','never query results or inferred numeric values',
  'exactly one sentence','No SQL, table or analysis is attached',
  'When creating a scheduled task or replying to the user','do not promise SQL'])
  assert(exposedDelivery.description.includes(instruction),instruction);
const reasonSchema=exposedDelivery.inputSchema.properties.empty_result_reason;
assert.equal(reasonSchema.minLength, 1);
assert(new RegExp(reasonSchema.pattern).test('合成原因'));
assert(!new RegExp(reasonSchema.pattern).test('  '));
for(const instruction of ['Required for every query before execution','including scheduled runs',
  'otherwise compose one','counting/scope sentence chosen before execution',
  'Never include query results','no SQL/table/analysis'])
  assert(reasonSchema.description.includes(instruction),instruction);

for(const changed of [{status:'error'},{result_class:'inconclusive'},{permission_scope:'other'}]) {
  const result={status:'validation_error',result_class:'policy_error',permission_scope:'query_plan',
    issues:[{code:'query_plan_already_consumed'}],...changed};
  assert(!userFailureMarkdown(result).includes('本轮未执行查询'));
}

for(const [id,reason] of [['used','已使用'],['expired','已过期或不存在'],['mismatch','与 SQL 不匹配']]) {
  const beforeQueries=queryCount;
  const args={sql:'SELECT private_synthetic_value FROM synthetic_secret',query_plan_id:'qplan_error_'+id};
  const expected=`# 数据请求未完成\n\n查询计划编号${reason}，本轮未执行查询。可以重新发一次问题再查。`;
  const reply=(await runPlugin([{name:'deliver_query_result_for_user',arguments:args,
    _meta:{botmuxTrustedCaller:{...protectedCaller,turnId:'om_plan_error_'+id}}}],
    {DATA_MCP_RESULT_DELIVERY_READ_POLICY:'receipt-only'}))[0].result;
  assert.deepEqual(JSON.parse(reply.content[0].text),{status:'submitted'});
  assert.deepEqual(Object.keys(reply._meta),['botmuxHostDelivery']);
  assert.equal(reply._meta.botmuxHostDelivery.markdown,expected);
  for(const value of ['SELECT','synthetic_secret','987654.32','SYNTHETIC_PRIVATE_PLAN','qplan_error_'])
    assert(!JSON.stringify(reply).includes(value));
  assert.equal(queryCount,beforeQueries+1);
  const sendsBefore=botmuxRecords().filter(row=>row.args[0]==='send').length;
  await runPlugin([{name:'deliver_query_result_for_user',arguments:args,
    _meta:{botmuxTrustedCaller:{...caller,turnId:'om_direct_plan_error_'+id}}}],{DATA_MCP_RESULT_DELIVERY_READ_POLICY:'legacy'});
  assert.equal(botmuxRecords().filter(row=>row.args[0]==='send').length,sendsBefore+1);
  assert.equal(latestSend().content,expected);
}

// Replace the generation between preparing an empty notice and its send guard.
// Import actual modules; no source-text assertions or production test hook.
const supersedeEntry=join(root,'supersede-empty.mjs');
writeFileSync(supersedeEntry,`
  import {ResultStore} from ${JSON.stringify(new URL('../src/mcp/result-store.js',import.meta.url).href)};
  const check=ResultStore.prototype.assertMetadataVersion;let checks=0;
  ResultStore.prototype.assertMetadataVersion=function(identity,revision,...rest){
    const result=check.call(this,identity,revision,...rest);
    if(++checks===1)this.put(identity,{state:'synthetic_new_generation'});
    return result;
  };
  await import(${JSON.stringify(new URL('../src/mcp/server.js',import.meta.url).href)});
`,{mode:0o600});
const sendsBeforeSuperseded=botmuxRecords().length;
const supersededReply=(await runPlugin([{name:'deliver_query_result_for_user',arguments:{sql:conditionalSql(50),query_plan_id:'qplan_silent_superseded',empty_result_reason:'合成旧条件'},_meta:{botmuxTrustedCaller:{...caller,turnId:'om_superseded_empty'}}}],
  {DATA_MCP_RESULT_DELIVERY_READ_POLICY:'legacy',DATA_MCP_TEST_SERVER_ENTRY:supersedeEntry}))[0];
assert.equal(toolPayload(supersededReply).status,'result_superseded');
assert.equal(botmuxRecords().length,sendsBeforeSuperseded,'a superseded empty explanation must never reach the provider');


if (process.env.DATA_MCP_TEST_BOTMUX_ROOT) {
  const {testEmptyResultGateway}=await import('./test-empty-result-gateway.mjs');
  await testEmptyResultGateway({pluginRoot,pluginHome,
    makeEnv:()=>fake.env({BOTMUX_SESSION_ID:'session_result_delivery_test',BOTMUX_PLUGIN_HOME:pluginHome,
      BOTMUX_PLUGIN_ID:'data-mcp',DATA_MCP_SERVICE_SOCKET_PATH:'disabled',
      DATA_MCP_RUN_QUERY_ENDPOINT:`http://127.0.0.1:${serviceAddress.port}/agent/run-query`,
      DATA_MCP_ENV_FILE:hostEnvFile,FAKE_BOTMUX_LOG:botmuxLog,
      DATA_MCP_RESULT_DELIVERY_READ_POLICY:'receipt-only'}),
    counts:()=>({queries:queryCount,modelCalls:conditionalModelCalls}),
  });
}

const runsBeforeFailedSend=nativeRuns, queriesBeforeFailedSend=queryCount;
const sendsBeforeFailedSend=botmuxRecords().filter(row=>row.args[0]==='send').length;
const failedSend=await runPlugin([{name:'deliver_query_result_for_user',arguments:{
  sql:'SELECT amount FROM fixture',query_plan_id:'synthetic-send-failure',question:'Synthetic final reply.',requested_outputs:['analysis'],
},_meta:{botmuxTrustedCaller:{...caller,turnId:'om_synthetic_send_failure'}}}],{
  DATA_MCP_RESULT_DELIVERY_READ_POLICY:'legacy',FAKE_BOTMUX_FAIL:'send',
});
assert.notEqual(toolPayload(failedSend[0]).status,'delivered');
assert.equal(queryCount-queriesBeforeFailedSend,1);
assert.equal(nativeRuns-runsBeforeFailedSend,1,'a started delivery failure cannot restart result processing');
assert.equal(botmuxRecords().filter(row=>row.args[0]==='send').length-sendsBeforeFailedSend,1,'a started delivery is never sent twice');

modelServer.close();
serviceServer.close();
console.log('trusted direct result delivery tests passed');
