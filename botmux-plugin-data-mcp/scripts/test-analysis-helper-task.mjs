// Real native CLI + OS sandbox; only inference is synthetic. No business data.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runNativeResultTask } from '../src/result-agent/native-cli.js';
import { createEvaluationTrace } from '../src/result-agent/evaluation-trace.js';
import { claudeTestRuntime } from './claude-test-runtime.mjs';

if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const root = mkdtempSync(join(tmpdir(), 'optional-helper-task-'));
const parentPath = process.env.PATH, parentPythonPath = process.env.PYTHONPATH;
const fallbackBin = mkdtempSync(join(root, 'fallback-bin-'));
const inheritedPath = [fallbackBin, parentPath].filter(Boolean).join(delimiter);
const helperRoot = fileURLToPath(new URL('../src/result-agent/python', import.meta.url));
const probe = `readonly-probe-${randomUUID()}`;
let fallback = false, calls = 0, runtime, expectedPython, providerRequests = [];
const failureCanary = "SYNTHETIC_EXCEPTION_PRIVATE_PAYLOAD";
const cliKind = process.argv.includes('--codex') ? 'codex' : 'claude';
// Run this extra import check with --check-pandas and a result venv containing pandas.
const checkPandas = process.argv.includes('--check-pandas');
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const server = createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const input = JSON.parse(raw); calls++; providerRequests.push(input);
  const prior = cliKind === 'claude' ? input.messages.findLast(message => message.role === 'tool')
    : input.input.findLast(item => item.type === 'function_call_output');
  // Execute examples taken from the actual provider request, not from source
  // text. This proves both CLI paths receive runnable API guidance.
  const strings = value => typeof value === 'string' ? [value] : value && typeof value === 'object'
    ? Object.values(value).flatMap(strings) : [];
  const providerText = strings(input).join('\n');
  if (calls === 1) {
    assert(!providerText.includes(runtime.DATA_MCP_RESULT_CLI_PYTHON), 'task prompt must not expose the configured Python executable path');
    assert.match(providerText, /\bpython3\b/, 'task prompt must expose the runnable Python command');
  }
  const examples = [...new Set([...providerText.matchAll(/```python\n([\s\S]*?)\n```/g)].map(match => match[1]))];
  const interpreterCheck = `import os, sys
configured_python = ${JSON.stringify(runtime.DATA_MCP_RESULT_CLI_PYTHON)}
assert os.path.samefile(os.path.dirname(sys.executable), os.path.dirname(configured_python)), 'Python must start from the configured bin directory'
assert os.path.samefile(sys.executable, configured_python), 'Python must select the configured executable'
assert list(sys.version_info) == ${JSON.stringify(expectedPython.version)}, 'Python must match the configured version'
assert sys.prefix == ${JSON.stringify(expectedPython.prefix)}, 'Python must keep the configured environment prefix'
`;
  const libraryCheck = checkPandas ? 'import pandas, openpyxl\n' : '';
  const directExcelCode = `${interpreterCheck}${libraryCheck}from openpyxl import Workbook, load_workbook
import mimetypes
workbook = Workbook()
workbook.active['A1'] = 17
workbook.save('tmp/synthetic.xlsx')
workbook.close()
verified = load_workbook('tmp/synthetic.xlsx', read_only=True)
assert verified.active['A1'].value == 17
verified.close()
assert not mimetypes.knownfiles
assert mimetypes.guess_type('sample.png')[0] == 'image/png'
`;
  const exampleCode = `from decimal import Decimal\nimport mimetypes\nknown_mime_files = list(mimetypes.knownfiles)\nassert ${examples.length} == 5, 'helper examples missing from provider request'\n${examples.join('\n')}\nassert trend['periods'][1]['totals']['amount'] == Decimal(0)\nassert comparison['change_pct'] == Decimal(50)\nassert summary['totals']['amount'] == Decimal('10.00')\nassert summary['groups'][0]['group']['group'] == 'B'\nassert next(g for g in summary['groups'] if g['group']['group']=='A')['shares_pct']['amount'] == Decimal('25.0000')\nassert figure['spec']['data']['values'][0]['value'] == Decimal('2.50')\nassert '2.50' in text\nassert checks['warnings'] == []\nassert mimetypes.knownfiles == known_mime_files\n`;
  const code = fallback
    ? `import json,pathlib\ntry:\n import dm_analysis\n raise AssertionError('expected import failure')\nexcept ModuleNotFoundError:\n d=json.load(open('input.json')); total=sum(int(r['a']) for r in d['rows'])\npathlib.Path('outputs/result.txt').write_text(str(total));pathlib.Path('reply.md').write_text('Ordinary Python fallback completed.')`
    : directExcelCode + exampleCode + `import dm_analysis as dm,json,pathlib,os\nd=json.load(open('input.json'));r=dm.summarize(d['rows'],['a']);assert r['totals']['a']==5\nassert dm.check(d['rows'],totals={'a':'5'})['warnings']==[]\ndm.record_custom('comparison')\nassert os.environ['PYTHONPATH']==str(pathlib.Path(dm.__file__).parent)\ntry:\n (pathlib.Path(dm.__file__).parent/${JSON.stringify(probe)}).write_text('must be denied')\n raise AssertionError('module directory was writable')\nexcept PermissionError:\n pass\npathlib.Path('outputs/result.txt').write_text(str(r['totals']['a']));pathlib.Path('reply.md').write_text('Optional helper completed.')`;
  const failedCode = `raise KeyError(${JSON.stringify(failureCanary)})`;
  const command = !fallback && calls === 1
    ? `python3 -c ${quote(failedCode)}`
    : fallback
    ? `PYTHONPATH=/nonexistent-helper-path python3 -c ${quote(code)}`
    : [
      'python3 -c "import dm_analysis, openpyxl"',
      `python -c ${quote(interpreterCheck + libraryCheck)}`,
      `python3 -c ${quote(code)}`,
    ].join(' && ');
  const complete = prior && (fallback || calls >= 3);
  if (cliKind === 'codex') {
    const item = complete ? { id: 'synth_message', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Complete.', annotations: [] }] }
      : { id: `synth_command_${calls}`, type: 'function_call', call_id: `synth_call_${calls}`, name: 'exec_command', arguments: JSON.stringify({ cmd: command, max_output_tokens: 100 }) };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (type, body) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`);
    emit('response.created', { response: { id: `resp_${calls}`, object: 'response', status: 'in_progress', output: [] } });
    emit('response.output_item.added', { output_index: 0, item: { ...item, ...(complete ? { content: [] } : { arguments: '' }) } });
    if (complete) emit('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: 'Complete.' });
    else emit('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: item.arguments });
    emit('response.output_item.done', { output_index: 0, item });
    emit('response.completed', { response: { id: `resp_${calls}`, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 } } });
    res.end(); return;
  }
  const delta = complete ? { content: 'Complete.' } : { tool_calls: [{ index: 0, id: `optional_helper_${calls}`, type: 'function', function: {
    name: 'Bash', arguments: JSON.stringify({ command, description: 'Synthetic local computation' }) } }] };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: complete ? 'stop' : 'tool_calls' }] })}\n\n`);
  res.end('data: [DONE]\n\n');
});
try {
  runtime = claudeTestRuntime();
  expectedPython = JSON.parse(execFileSync(runtime.DATA_MCP_RESULT_CLI_PYTHON, ['-c',
    'import json, sys; print(json.dumps(dict(prefix=sys.prefix, version=list(sys.version_info))))',
  ], { encoding: 'utf8' }));
  for (const executable of ['python', 'python3']) {
    writeFileSync(join(fallbackBin, executable), '#!/bin/sh\nexit 73\n', { mode: 0o700 });
  }
  runtime.DATA_MCP_RESULT_CLI_READONLY_ROOTS = JSON.stringify([
    ...JSON.parse(runtime.DATA_MCP_RESULT_CLI_READONLY_ROOTS), fallbackBin,
  ]);
  process.env.PATH = inheritedPath;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  for (fallback of [false, true]) {
    calls = 0; providerRequests = [];
    const evaluationTrace = createEvaluationTrace();
    const result = await runNativeResultTask({ evaluationTrace, pluginHome: join(root, 'plugin'), taskId: randomUUID(),
      config: { endpoint: new URL(`http://127.0.0.1:${server.address().port}/v1/chat/completions`), model: 'claude-synthetic-private',
        maxAttempts: 1, deadlineMs: Date.now() + 40000 }, envelope: { manifest: { row_count: 2 }, rows: [{ a: '2' }, { a: 3 }] },
      question: 'Compute the synthetic total, using any suitable ordinary approach.', outputs: ['document'],
      runtimeConfig: { value: key => key === 'DATA_MCP_RESULT_CLI_KIND' ? cliKind : runtime[key] }, validateNarrative: text => assert.equal(text,
        fallback ? 'Ordinary Python fallback completed.' : 'Optional helper completed.') });
    assert.equal(readFileSync(result.files[0].path, 'utf8'), '5');
    assert.equal(calls, fallback ? 2 : 3);
    const trace = evaluationTrace.read(result.audit.modelAttemptCount);
    assert.deepEqual(trace.events.filter(event => event.tool === 'model').map(event => event.round), fallback ? [1, 2] : [1, 2, 3]);
    assert(trace.events.some(event => event.tool === 'execute_script' && event.round === (fallback ? 1 : 2) && event.status === 'completed'));
    assert.deepEqual(trace.events.filter(event => event.tool === 'execute_script' && event.status === 'failed')
      .map(event => event.errorType), fallback ? [] : ['KeyError']);
    assert(!JSON.stringify(trace).includes(failureCanary));
    if (fallback) assert(!trace.events.some(event => event.tool === 'import_helper' || event.tool === 'helper_function'));
    else {
      assert(trace.events.some(event => event.tool === 'import_helper' && event.status === 'completed'));
      assert.deepEqual(trace.events.filter(event => event.tool === 'helper_function').map(event => event.function).sort(),
        ['chart', 'check', 'check', 'compare', 'render_reply', 'summarize', 'summarize', 'summarize']);
      assert(trace.events.filter(event => event.tool === 'helper_function').every(event => event.elapsedMs >= 0));
    }
    assert(!JSON.stringify(trace).includes(probe));
    if (cliKind === 'claude') {
      assert.deepEqual(providerRequests[1].messages.slice(0, providerRequests[0].messages.length), providerRequests[0].messages,
        'later provider requests must retain the already-converted conversation prefix');
    }
    if (!fallback) {
      assert.deepEqual(result.audit.analysisHelperUsage.functions, { summarize: 3, compare: 1, chart: 1, render_reply: 1, check: 2 });
      assert.deepEqual(result.audit.analysisHelperUsage.customSelfReported, { comparison: 1 });
    } else assert.deepEqual(result.audit.analysisHelperUsage.functions, {});
    assert.equal(existsSync(join(helperRoot, probe)), false);
    assert.equal(process.env.PATH, inheritedPath);
    assert.equal(process.env.PYTHONPATH, parentPythonPath);
  }
  console.log(`${cliKind} native task: bare python and python3 matched the configured executable, bin directory and version, ${checkPandas ? 'pandas and openpyxl imports from both commands, ' : ''}direct openpyxl workbook round-trip, helper examples, readonly write rejection, telemetry and ordinary fallback passed`);
} finally {
  if (parentPath === undefined) delete process.env.PATH; else process.env.PATH = parentPath;
  // A failed readonly guard may create only this unique disposable probe.
  rmSync(join(helperRoot, probe), { force: true });
  server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
