import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mock } from 'node:test';
import { setTimeout as realTimeout } from 'node:timers/promises';
import { runNativeResultTask, disposeNativeResultTasks } from '../src/result-agent/native-cli.js';
import { claudeTestRuntime } from './claude-test-runtime.mjs';

const root = mkdtempSync(join(tmpdir(), 'claude-lifecycle-'));
const values = claudeTestRuntime();
let mode, requests = 0, notify, effects = 0;
const server = createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const payload = JSON.parse(raw); requests++; notify?.();
  if (mode === 'retry') { res.writeHead(503); res.end('{"error":{"message":"synthetic unavailable"}}'); return; }
  if (mode === 'cancel') return;
  const chunk = value => res.write(`data: ${JSON.stringify(value)}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (mode === 'malformed' || mode === 'duplicate') {
    const delta = requests === 1 ? { tool_calls: [
      { index: 0, id: 'valid_write', function: { name: payload.tools.find(tool => tool.function.name.endsWith('lark_cli')).function.name, arguments: '{"args":["synthetic-write"]}' } },
      mode === 'duplicate' ? { index: 1, id: 'valid_write', function: { name: payload.tools.find(tool => tool.function.name.endsWith('lark_cli')).function.name, arguments: '{"args":["synthetic-write"]}' } }
        : { index: 1, id: 'broken_tool', function: { name: 'Bash', arguments: '{broken' } },
    ] } : { content: 'Must not recover a malformed tool stream.' };
    chunk({ choices: [{ index: 0, delta, finish_reason: null }] });
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: requests === 1 ? 'tool_calls' : 'stop' }] });
    res.end('data: [DONE]\n\n'); return;
  }
  chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'slow', function: { name: 'Bash',
    arguments: JSON.stringify({ command: 'python3 -c \'import pathlib,time;pathlib.Path("tmp/started").write_text("started");\nwhile pathlib.Path("input.json").exists(): time.sleep(0.1)\'', description: 'Synthetic slow task' }) } }] }, finish_reason: null }] });
  chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  res.end('data: [DONE]\n\n');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
function run(deadlineMs) {
  const taskId = randomUUID(), home = join(root, 'plugin');
  return { path: join(home, 'active-results-v1', 'native-tasks', taskId),
    result: runNativeResultTask({ pluginHome: home, taskId,
      config: { endpoint: new URL(`http://127.0.0.1:${server.address().port}/v1/chat/completions`), model: 'claude-synthetic-private', maxAttempts: ['malformed', 'duplicate'].includes(mode) ? 2 : 1, deadlineMs },
      envelope: { manifest: { row_count: 1 }, rows: [{ value: 'synthetic' }] }, question: 'Use the ordinary tool.', outputs: ['analysis'],
      ...(['malformed', 'duplicate'].includes(mode) ? { executeHostTool: async () => { effects++; return { exitCode: 0, stdout: 'synthetic write ACK', effectsPossible: true }; } } : {}),
      runtimeConfig: { value: key => values[key] }, validateNarrative() {} }).then(() => ({ success: true }), error => ({ error })) };
}
try {
  mode = 'deadline'; requests = 0;
  const started = new Promise(resolve => { notify = resolve; });
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const slow = run(Date.now() + 5000);
  await Promise.race([started, realTimeout(10000).then(() => { throw new Error('CLI never requested model'); })]);
  // Wait for actual Bash execution AFTER the provider stream and its request
  // timer have finished. Advancing at first HTTP arrival would test only the
  // provider timeout and miss a missing task-level watchdog.
  const marker = join(slow.path, 'tmp', 'started');
  let observed = false;
  for (let i = 0; i < 500; i++) {
    if (existsSync(marker)) { observed = true; break; }
    await realTimeout(20);
  }
  assert(observed, 'real native Bash did not begin');
  mock.timers.tick(5001);
  const timeout = await Promise.race([slow.result, realTimeout(1000).then(() => ({ missingDeadline: true }))]);
  assert.equal(timeout.error?.message, 'result_agent_timeout'); assert.equal(existsSync(slow.path), false);
  mock.timers.reset();
  console.log('Claude absolute deadline: real CLI/OS sandbox + fake parent clock stops long tool before another model request');

  mode = 'retry'; requests = 0; notify = undefined;
  const failed = await run(Date.now() + 10000).result;
  assert(failed.error); assert.equal(requests, 1);
  console.log('Claude retries: maxAttempts=1 causes exactly one real upstream request on 503');

  mode = 'cancel'; requests = 0;
  const waiting = new Promise(resolve => { notify = resolve; });
  const cancel = run(Date.now() + 10000);
  await Promise.race([waiting, realTimeout(10000).then(() => { throw new Error('CLI never requested model'); })]);
  disposeNativeResultTasks();
  const stopped = await cancel.result;
  assert.equal(stopped.error?.message, 'result_agent_cli_stopped'); assert.equal(existsSync(cancel.path), false);
  assert.equal(requests, 1);
  console.log('Claude operator cancellation: active stream revoked, task removed, no second execution');

  for (mode of ['malformed', 'duplicate']) {
    requests = 0; effects = 0; notify = undefined;
    const malformed = await run(Date.now() + 10000).result;
    assert.equal(malformed.error?.message, 'result_agent_claude_provider_invalid');
    assert.equal(effects, 0); assert.equal(requests, 1);
    console.log(`Claude ${mode} tool batch: zero host effects and immediate task failure without recovery`);
  }
} finally {
  mock.timers.reset(); disposeNativeResultTasks();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
