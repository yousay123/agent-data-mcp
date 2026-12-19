// Optional acceptance: real Claude Code -> real protected gateway -> actual
// plugin stdio server. Only model/query endpoints and Feishu send are synthetic.
// Run with fenced Bun and DATA_MCP_TEST_BOTMUX_ROOT pointing to an unchanged host.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { installFakeBotmux } from './test-botmux-fixture.mjs';
import { canonicalContext } from './test-result-context-fixture.mjs';
assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
assert(process.env.DATA_MCP_TEST_BOTMUX_ROOT, 'unchanged host checkout required');
const host = resolve(process.env.DATA_MCP_TEST_BOTMUX_ROOT);
const binary = process.env.DATA_MCP_TEST_CLAUDE_BIN || 'claude';
const version = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 10000 }).trim();
const { Client } = await import(host + '/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js');
const { StdioClientTransport } = await import(host + '/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js');
const { StreamableHTTPServerTransport } = await import(host + '/node_modules/@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js');
const { PluginMcpGateway } = await import(host + '/src/core/plugins/mcp/gateway.ts');
const { protectedResultEgressPolicy } = await import(host + '/src/core/plugins/mcp/result-egress-policy.ts');
const { ProtectedMcpTurnLifetime } = await import(host + '/src/core/plugins/mcp/protected-turn-lifetime.ts');
const { trustedCallerForScheduledTask } = await import(host + '/src/core/scheduled-turn-provenance.ts');
const { ProtectedResultStore } = await import(host + '/src/services/protected-result-store.ts');
const { deliverProtectedResult } = await import(host + '/src/services/protected-result-delivery.ts');
const { pluginHome: hostPluginHome } = await import(host + '/src/core/plugins/paths.ts');
const plugin = dirname(dirname(fileURLToPath(import.meta.url)));
const root = mkdtempSync(join(tmpdir(), 'claude-required-reason-'));
const home = join(root, 'plugin'); mkdirSync(join(home, 'outbound'), { recursive: true, mode: 0o700 });
mkdirSync(dirname(hostPluginHome('data-mcp')), { recursive: true }); symlinkSync(home, hostPluginHome('data-mcp'));
const fake = installFakeBotmux(root), sent = [], calls = [], requests = [];
let httpTransport, child, clientBlocked;
const server = createServer(async (req, res) => {
  try {
    if (req.url === '/mcp') { await httpTransport.handleRequest(req, res); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (req.url === '/query') {
      calls.push(JSON.parse(raw)); res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'success', query_id: 'synthetic_empty', row_count: 0, rows: [], columns: [],
        result_context: canonicalContext([]) })); return;
    }
    if (req.url === '/tokenize') { res.end('{"count":100,"max_model_len":262144}'); return; }
    if (req.url?.startsWith('/v1/messages/count_tokens')) { res.end('{"input_tokens":100}'); return; }
    assert(req.url?.startsWith('/v1/messages'), 'unexpected local model route');
    const body = JSON.parse(raw), tool = body.tools.find(item => item.name.endsWith('deliver_query_result_for_user'));
    assert(tool?.input_schema.required.includes('empty_result_reason'), 'required schema must reach actual Claude provider request');
    requests.push(body);
    const results = body.messages.flatMap(message => Array.isArray(message.content)
      ? message.content.filter(part => part.type === 'tool_result') : []);
    if (results.length === 1) {
      clientBlocked = results[0].is_error === true;
      if (clientBlocked) {
        assert(JSON.stringify(results[0]).includes('empty_result_reason')); assert.equal(calls.length, 0); assert.equal(sent.length, 0);
      } else {
        assert(JSON.stringify(results[0]).includes('submitted')); assert.equal(calls.length, 1); assert.equal(sent.length, 1);
      }
    }
    const arguments_ = { sql: 'SELECT synthetic_value WHERE 1 = 0', query_plan_id: results.length ? 'qplan_synthetic_present' : 'qplan_synthetic_missing',
      question: 'Synthetic empty-result test.', requested_outputs: ['analysis'], ...(results.length ? { empty_result_reason: '合成条件未匹配' } : {}) };
    const block = results.length < 2 ? { type: 'tool_use', id: 'synthetic_' + results.length, name: tool.name, input: arguments_ }
      : { type: 'text', text: 'Synthetic acceptance complete.' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
    emit('message_start', { message: { id: 'synthetic_message_' + requests.length, type: 'message', role: 'assistant', model: body.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } });
    emit('content_block_start', { index: 0, content_block: block.type === 'tool_use' ? {...block,input:{}} : {...block,text:''} });
    emit('content_block_delta', {index:0, delta: block.type === 'tool_use' ? {type:'input_json_delta',partial_json:JSON.stringify(block.input)} : {type:'text_delta',text:block.text}});
    emit('content_block_stop', { index: 0 });
    emit('message_delta', { delta: { stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
    emit('message_stop', {}); res.end();
  } catch (error) { server.testError = error; if (!res.headersSent) res.writeHead(500); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const envFile = join(root, 'host.env');
writeFileSync(envFile, [`DATA_MCP_RESULT_MODEL_ENDPOINT=${base}/internal-model`, 'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1',
  `DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=${base}/tokenize`, 'DATA_MCP_RESULT_MODEL=synthetic',
  'DATA_MCP_RESULT_MODEL_API_KEY=synthetic-key', 'DATA_MCP_RESULT_BINDING_HMAC_KEY=0123456789abcdef0123456789abcdef'].join('\n'), { mode: 0o600 });
const env = fake.env({ BOTMUX_PLUGIN_HOME: home, BOTMUX_PLUGIN_ID: 'data-mcp', DATA_MCP_SERVICE_SOCKET_PATH: 'disabled',
  DATA_MCP_RUN_QUERY_ENDPOINT: base + '/query', DATA_MCP_ENV_FILE: envFile, DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only' });
const task = { id: 'synthetic_claude', ownerOpenId: 'ou_synthetic', ownerUnionId: 'on_synthetic' };
const turnId = `schedule:${task.id}:11111111-1111-4111-8111-111111111111`;
const identity = { turnId, identityTurnId: turnId, caller: trustedCallerForScheduledTask(task, 'cli_synthetic'),
  sessionOrigin: { bindingId: 'synthetic-binding', runtime: { runtimeId: 'synthetic-runtime', epoch: 1 } }, dispatchAttempt: 1 };
const downstream = new Client({ name: 'synthetic-plugin-client', version: '1' }, { capabilities: {} });
const transport = new StdioClientTransport({ command: 'node', args: [join(plugin, 'dist/mcp/server.js')], env, stderr: 'pipe' });
const lifetime = new ProtectedMcpTurnLifetime({ currentIdentity: () => identity });
const store = new ProtectedResultStore(join(root, 'ledger'));
const gateway = new PluginMcpGateway([], env, { resultEgressPolicy: protectedResultEgressPolicy(true), trustedTurnIdentity: () => identity,
  protectedResultDeliveryAvailable: () => true, trustedResultStatus: async () => ({ status: 'delivered', messageIds: ['om_synthetic'] }),
  protectedCallLifetime: call => lifetime.begin(call), trustedResultDelivery: async input => {
    const receipt = await deliverProtectedResult({ store, context: { appId: 'cli_synthetic', pluginId: 'data-mcp', sessionId: env.BOTMUX_SESSION_ID,
      turnId, ownerUnionId: 'on_synthetic', chatId: 'oc_synthetic', rootMessageId: 'om_synthetic' }, deliveryId: input.delivery.deliveryId,
      markdown: input.delivery.markdown, files: [], assertAuthority: input.assertCurrent, upload: async () => { throw Error('unexpected attachment'); },
      send: async () => { sent.push(input.delivery.markdown); return 'om_synthetic_' + sent.length; }, render: markdown => JSON.stringify({ body: markdown }) });
    return { delivered: true, deliveryId: input.delivery.deliveryId, fileCount: 0, messageIds: receipt.messageIds };
  } });
try {
  await downstream.connect(transport); await gateway.ensureInitialized();
  // Reuse the real gateway catalogue and dispatch, bypassing installation discovery only.
  gateway.connections = [{ pluginId: 'data-mcp', routeName: 'synthetic', server: { transport: 'stdio' }, client: downstream, transport,
    capabilities: { tools: {} }, key: 'synthetic', toolTimeoutMs: 60000, pluginDir: home }];
  httpTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), enableJsonResponse: true });
  await gateway.connect(httpTransport);
  const cliEnv = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'BOTMUX_FENCED_RUN', 'TMUX_TMPDIR']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]));
  Object.assign(cliEnv, { CLAUDE_CONFIG_DIR: join(root, 'claude'), ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: 'synthetic-token',
    ANTHROPIC_MODEL: 'claude-synthetic', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', CLAUDE_CODE_MAX_RETRIES: '0' });
  child = spawn(binary, ['--print', '--verbose', '--output-format', 'stream-json', '--model', 'claude-synthetic', '--tools', '',
    '--permission-mode', 'bypassPermissions', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands',
    '--settings', '{"disableAllHooks":true}', '--mcp-config', JSON.stringify({ mcpServers: { synthetic: { type: 'http', url: base + '/mcp' } } })], { cwd: root, env: cliEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end('Run the synthetic tool acceptance.');
  let out = '', err = ''; child.stdout.on('data', x => { out += x; }); child.stderr.on('data', x => { err += x; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 60000);
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }); clearTimeout(timeout);
  if (server.testError) throw server.testError;
  assert.equal(code, 0, err + out);
  assert.equal(typeof clientBlocked, 'boolean', 'the missing-argument tool result must reach the next real provider request');
  assert.equal(calls.length, clientBlocked ? 1 : 2); assert.equal(sent.length, calls.length);
  if (!clientBlocked) assert.equal(sent[0], '本轮已查询，结果为空；原因：查询条件未匹配到记录');
  assert.equal(sent.at(-1), '本轮已查询，结果为空；原因：合成条件未匹配');
  console.log(JSON.stringify({ version, clientBlockedMissingArgument: clientBlocked, requiredAdvertised: true,
    realGateway: true, realPlugin: true, syntheticQueries: calls.length, syntheticDeliveries: sent.length }));
} finally { child?.kill('SIGKILL'); lifetime.clear(); await gateway.close(); await downstream.close(); server.closeAllConnections();
  await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); }
