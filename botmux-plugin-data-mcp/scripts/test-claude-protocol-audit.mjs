import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachClaudeProtocol } from '../src/result-agent/claude-cli.js';
import { safeClaudeProtocolAudit } from '../src/result-agent/claude-protocol-audit.js';
import { ResultStore } from '../src/mcp/result-store.js';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installFakeBotmux } from './test-botmux-fixture.mjs';
import { canonicalContext } from './test-result-context-fixture.mjs';
assert.equal(process.env.BOTMUX_FENCED_RUN, '1');

// Independently constructed synthetic protocol fixtures, never captured output.
const taskId = '22222222-2222-4222-8222-222222222222', model = 'synthetic-model';
const privateText = 'SYNTHETIC_BODY_ARGUMENT_SQL_ROW';
const init = { type: 'system', subtype: 'init', session_id: taskId, model, tools: ['Bash', 'Read'] };
const assistant = { type: 'assistant', session_id: taskId, message: { content: [{ type: 'text', text: privateText }] } };
const result = { type: 'result', session_id: taskId, subtype: 'success', result: privateText };
const toolUse = name => ({ ...assistant, message: { content: [{ type: 'tool_use', id: 'synthetic-call', name,
  input: { command: privateText, file_path: privateText } }] } });
const cases = [
  ['line_too_long', [init, 'x'.repeat(4097)]],
  ['json_parse_failed', [init, '{' + privateText]],
  ['init_duplicate', [init, init]],
  ['init_session_mismatch', [{ ...init, session_id: privateText }]],
  ['init_model_mismatch', [{ ...init, model: privateText }]],
  ['init_tools_invalid', [{ ...init, tools: { body: privateText } }]],
  ['init_tool_not_allowed', [{ ...init, tools: ['Read', 'Synthetic.Bad/Tool\n名'] }], 'Synthetic.Bad_Tool__'],
  ['assistant_before_init', [assistant]],
  ['assistant_session_mismatch', [init, { ...assistant, session_id: privateText }]],
  ['tool_not_allowed', [init, toolUse('Synthetic.Bad/Tool\n名')], 'Synthetic.Bad_Tool__'],
  ['tool_result_session_mismatch', [init, toolUse('Bash'), { type: 'user', session_id: privateText,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'synthetic-call', content: privateText }] } }]],
  ['result_before_init', [result]],
  ['result_session_mismatch', [init, { ...result, session_id: privateText }]],
  ['result_not_string', [init, { ...result, result: { body: privateText } }]],
  ['event_processing_failed', [init, null]],
];
function run(events) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const audit = {}, errors = [], completed = [];
  attachClaudeProtocol(child, { model, taskId, audit, maxBytes: 4096, countBytes() {},
    timing: { startTurn() {}, endTurn() {}, item() {}, imageToolRequested() {} },
    fail: error => errors.push(error.message), complete: text => completed.push(text) });
  for (const event of events) child.stdout.write((typeof event === 'string' ? event : JSON.stringify(event)) + '\n');
  child.stdout.write(JSON.stringify(result) + '\n'); // no completion after terminal rejection
  child.stdout.end(); child.stdin.end();
  return { audit, errors, completed };
}
const root = mkdtempSync(join(tmpdir(), 'claude-protocol-audit-'));
try {
  const store = new ResultStore({ pluginHome: root, secret: 's'.repeat(32) });
  const identity = { appId: 'cli_synthetic', unionId: 'on_synthetic', sessionId: 'synthetic' };
  const save = detail => {
    store.audit(identity, 'synthetic-turn', 'synthetic-question', 1, 'result_agent_claude_protocol_invalid', 1000, detail);
    return JSON.parse(readFileSync(join(root, 'active-results-v1/audit.jsonl'), 'utf8').trim().split('\n').at(-1));
  };
  for (const [reason, events, tool] of cases) {
    const actual = run(events);
    const warning = ['json_parse_failed', 'init_tool_not_allowed', 'tool_not_allowed'].includes(reason);
    assert.deepEqual(actual.errors, warning ? [] : ['result_agent_claude_protocol_invalid'], reason);
    assert.deepEqual(actual.completed, warning ? [privateText] : [], reason);
    if (warning) assert.equal(actual.audit.protocolRejectCount, 1);
    assert.equal(actual.audit.protocolRejectReason, reason, reason);
    assert.equal(actual.audit.protocolRejectTool, tool, reason);
    const sequence = events.filter(event => event && typeof event === 'object').map(event => ({ type: event.type,
      ...(event.subtype ? { subtype: event.subtype } : {}) }));
    if (reason === 'event_processing_failed') sequence.push({ type: 'unknown' });
    assert.deepEqual(actual.audit.protocolEventSequence, sequence, reason);
    const saved = save(actual.audit);
    assert.equal(saved.protocol_reject_reason, reason, reason);
    assert.equal(saved.protocol_reject_tool, tool, reason);
    assert.deepEqual(saved.protocol_event_sequence, sequence, reason);
    assert(!JSON.stringify(saved).includes(privateText), reason);
  }
  const longName = 'Synthetic.' + 'a'.repeat(80) + '/untrusted';
  const long = run([init, ...Array.from({ length: 25 }, () => assistant), toolUse(longName)]);
  assert.equal(long.audit.protocolRejectTool, longName.slice(0, 64));
  assert.deepEqual(long.audit.protocolEventSequence, Array.from({ length: 20 }, () => ({ type: 'assistant' })));
  const unknown = run([init, { type: privateText, subtype: privateText, body: privateText },
    { type: 'system', subtype: privateText, body: privateText }, toolUse('Forbidden')]);
  assert.deepEqual(unknown.audit.protocolEventSequence, [{ type: 'system', subtype: 'init' },
    { type: 'unknown', subtype: 'unknown' }, { type: 'system', subtype: 'unknown' }, { type: 'assistant' }]);
  assert(!JSON.stringify(unknown.audit).includes(privateText));
  const last = save({ protocolRejectReason: 'tool_not_allowed', protocolRejectTool: longName + '\n',
    protocolEventSequence: Array.from({ length: 30 }, () => ({ type: privateText, subtype: privateText, body: privateText })), body: privateText });
  assert.equal(last.protocol_reject_tool, longName.slice(0, 64));
  assert.equal(last.protocol_event_sequence.length, 20);
  assert(last.protocol_event_sequence.every(tag => JSON.stringify(tag) === '{"type":"unknown","subtype":"unknown"}'));
  assert(!JSON.stringify(last).includes(privateText));
  const replaced = save({ protocolRejectReason: 'tool_not_allowed', protocolRejectTool: 'Synthetic/Name\n名' });
  assert.equal(replaced.protocol_reject_tool, 'Synthetic_Name__');
  assert.deepEqual(safeClaudeProtocolAudit({ protocolRejectReason: privateText, protocolRejectTool: privateText }), {});
  assert.equal(safeClaudeProtocolAudit({ protocolRejectReason: 'json_parse_failed', protocolRejectTool: privateText }).protocolRejectTool, undefined);
  assert.equal(save({ protocolRejectReason: privateText }).protocol_reject_reason, undefined);
  const success = run([init, assistant]);
  assert.deepEqual(success.completed, [privateText]); assert.deepEqual(success.errors, []); assert.deepEqual(success.audit, {});
  const inference = run([init, { ...result, is_error: true }]);
  assert.deepEqual(inference.errors, ['result_agent_claude_inference_failed']); assert.deepEqual(inference.audit, {});

  // Real native process + worker IPC + MCP server audit/card path. Claude's
  // production sandbox is macOS-only; all parser/store cases above run on Linux too.
  if (process.platform === 'darwin' && !process.argv.includes('--unit-only')) {
    const cli = join(root, 'synthetic-claude');
    writeFileSync(cli, `#!${process.execPath}
const readline = require('node:readline');
readline.createInterface({input: process.stdin}).once('line', line => {
 if(!JSON.parse(line).message.content.includes('ordinary Read tool'))throw Error('wrong Claude image tool');
 const args = process.argv;
 const session = args[args.indexOf('--session-id') + 1], model = args[args.indexOf('--model') + 1];
 for (const event of [
  {type:'system',subtype:'init',session_id:session,model,tools:['Bash']},
  {type:'assistant',session_id:session,message:{content:[{type:'tool_use',id:'synthetic',name:'Synthetic.Forbidden/Tool',input:{command:'SYNTHETIC_BODY_ARGUMENT_SQL_ROW'}}]}},
  {type:'user',session_id:session,message:{role:'user',content:[{type:'tool_result',tool_use_id:'synthetic',is_error:true,content:'No such tool'}]}},
  {type:'result',subtype:'success',session_id:session,result:'Synthetic recovered.'}
 ]) process.stdout.write(JSON.stringify(event)+'\\n');
});`, { mode: 0o700 });
    const columns = [{ name: 'synthetic_value', type: 'String' }];
    const service = createServer(async (req, res) => {
      req.resume(); await new Promise(resolve => req.on('end', resolve));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url === '/tokenize' ? { count: 100, max_model_len: 262144 } : {
        status: 'success', datasource: 'tchouse-c', columns, rows: [{ synthetic_value: '42' }], row_count: 1,
        truncated: false, truncation_uncertain: false, result_context: canonicalContext(columns) }));
    });
    await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${service.address().port}`;
      const envfile = join(root, 'synthetic.env'), home = join(root, 'plugin-home');
      writeFileSync(envfile, [
        `DATA_MCP_RESULT_MODEL_ENDPOINT=${base}/model`, `DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=${base}/tokenize`,
        'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1', 'DATA_MCP_RESULT_MODEL=synthetic-model',
        `DATA_MCP_RESULT_CLI_BIN=${cli}`, 'DATA_MCP_RESULT_CLI_KIND=claude',
        'DATA_MCP_RESULT_CLI_READONLY_ROOTS=["/opt/homebrew"]',
        `DATA_MCP_RESULT_CLI_PYTHON=${process.env.DATA_MCP_TEST_PYTHON || 'python3'}`,
        'DATA_MCP_RESULT_BINDING_HMAC_KEY=0123456789abcdef0123456789abcdef',
      ].join('\n'), { mode: 0o600 });
      const plugin = fileURLToPath(new URL('../', import.meta.url)), fake = installFakeBotmux(root);
      const child = spawn(process.execPath, [join(plugin, 'dist/mcp/server.js')], { cwd: plugin,
        env: fake.env({ BOTMUX_PLUGIN_HOME: home, BOTMUX_SESSION_ID: 'synthetic-session', DATA_MCP_ENV_FILE: envfile,
          DATA_MCP_SERVICE_SOCKET_PATH: 'disabled', DATA_MCP_RUN_QUERY_ENDPOINT: base + '/query',
          DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only' }), stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
      const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => {
        try { assert.equal(code, 0, stderr); resolve(); } catch (error) { reject(error); }
      }); });
      child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'deliver_query_result_for_user', arguments: { query_plan_id: 'qplan_synthetic', sql: 'SELECT fixture',
          question: 'Summarize synthetic input', empty_result_reason: 'Synthetic condition', requested_outputs: ['analysis'] },
        _meta: { botmuxTrustedCaller: { requestUserOpenId: 'ou_synthetic', requestUserUnionId: 'on_synthetic',
          requestLarkAppId: 'cli_synthetic', senderType: 'user', turnId: 'om_synthetic', hostCapabilities: ['result_delivery_receipt_only_v1'] } },
      } }) + '\n');
      await done;
      const reply = JSON.parse(stdout.trim()), delivery = reply.result._meta.botmuxHostDelivery;
      assert(delivery.markdown.includes('Synthetic recovered.'));
      assert(!delivery.markdown.includes('result_agent_claude_protocol_invalid'));
      const logs = readFileSync(join(home, 'active-results-v1/audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      const rejected = logs.find(row => row.protocol_reject_reason === 'tool_not_allowed');
      assert(rejected, 'protocol metadata must survive native task, worker and server audit projection');
      assert.equal(rejected.protocol_reject_tool, 'Synthetic.Forbidden_Tool');
      assert.deepEqual(rejected.protocol_event_sequence, [{ type: 'system', subtype: 'init' }, { type: 'assistant' }]);
      assert(!JSON.stringify(logs).includes(privateText));
      assert(!stdout.includes('Synthetic.Forbidden') && !stdout.includes('tool_not_allowed') && !stdout.includes(privateText));
      console.log('Claude protocol diagnostics survive native worker/server audit without changing error card or receipt');
    } finally { service.closeAllConnections(); await new Promise(resolve => service.close(resolve)); }
  }
  console.log(`Claude protocol audit: ${cases.length} rejection reasons, expected outcomes, bounded enums/tool names and persisted privacy passed`);
} finally { rmSync(root, { recursive: true, force: true }); }
