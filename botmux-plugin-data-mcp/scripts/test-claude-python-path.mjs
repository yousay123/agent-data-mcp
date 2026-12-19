import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runNativeResultTask } from '../src/result-agent/native-cli.js';
import { claudeTestRuntime } from './claude-test-runtime.mjs';

// Real Claude and OS sandbox, real symlinked Python venv, local fake model.
// The inherited PATH deliberately selects a failing python3. Configuration
// must fix only the task, without realpath'ing away venv identity or changing
// which Claude binary was selected. No model service or credentials are used.
const root = mkdtempSync(join(tmpdir(), 'claude-python-path-'));
const venv = join(root, 'result python venv'), fallback = join(root, 'fallback');
const originalPath = process.env.PATH;
let configured = false, toolFailed = false, calls = 0;
const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
const server = createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const input = JSON.parse(raw); calls++;
  assert.equal(req.url, '/v1/chat/completions');
  const result = input.messages.findLast(message => message.role === 'tool');
  const code = `import json,pathlib,sys; assert sys.prefix == ${JSON.stringify(realpathSync(venv))}; d=json.load(open("input.json")); pathlib.Path("outputs/result.txt").write_text(str(int(d["rows"][0]["a"])*int(d["rows"][0]["b"]))); pathlib.Path("reply.md").write_text("Configured venv selected.")`;
  if (result) toolFailed = result.content.startsWith('Tool execution failed:');
  const delta = result ? { content: 'Complete.' } : { tool_calls: [{ index: 0, id: 'python_task', type: 'function', function: {
    name: 'Bash', arguments: JSON.stringify({ command: `python3 -c ${quote(code)}`, description: 'Use the task Python environment' }) } }] };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: result ? 'stop' : 'tool_calls' }] })}\n\n`);
  res.end('data: [DONE]\n\n');
});
try {
  const runtime = claudeTestRuntime();
  execFileSync(runtime.DATA_MCP_RESULT_CLI_PYTHON, ['-m', 'venv', '--without-pip', venv], { timeout: 30000, stdio: 'pipe' });
  mkdirSync(fallback);
  writeFileSync(join(fallback, 'python3'), '#!/bin/sh\nexit 73\n', { mode: 0o700 });
  writeFileSync(join(venv, 'bin', 'claude'), '#!/bin/sh\nexit 77\n', { mode: 0o700 });
  process.env.PATH = [fallback, originalPath].filter(Boolean).join(delimiter);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  for (configured of [false, true]) {
    toolFailed = false; calls = 0;
    const values = { DATA_MCP_RESULT_CLI_KIND: 'claude',
      DATA_MCP_RESULT_CLI_PYTHON: configured ? join(venv, 'bin', 'python3') : undefined,
      DATA_MCP_RESULT_CLI_READONLY_ROOTS: JSON.stringify([
        ...JSON.parse(runtime.DATA_MCP_RESULT_CLI_READONLY_ROOTS), venv, fallback,
      ]) };
    let output, failure;
    try {
      output = await runNativeResultTask({ pluginHome: join(root, 'plugin'), taskId: randomUUID(),
        config: { endpoint: new URL(`http://127.0.0.1:${server.address().port}/v1/chat/completions`), model: 'claude-synthetic-private', maxAttempts: 1, deadlineMs: Date.now() + 30000 },
        envelope: { manifest: { row_count: 1 }, rows: [{ a: '17', b: '23' }] }, question: 'Compute the synthetic product.', outputs: ['document'],
        runtimeConfig: { value: key => values[key] }, validateNarrative: text => assert.equal(text, 'Configured venv selected.') });
    } catch (error) { failure = error; }
    assert.equal(calls, 2);
    if (configured) {
      assert.ifError(failure); assert.equal(toolFailed, false);
      assert.equal(readFileSync(output.files[0].path, 'utf8'), '391');
      assert.equal(output.markdown, 'Configured venv selected.');
    } else { assert(failure); assert.equal(toolFailed, true); }
  }
  assert.equal(process.env.PATH, [fallback, originalPath].filter(Boolean).join(delimiter));
  console.log('Claude Python PATH: hostile inherited python fails; configured symlinked venv with spaces succeeds; Claude selection and parent PATH unchanged');
} finally {
  if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
  server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
