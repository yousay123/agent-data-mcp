import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { handleClaudeInference } from '../src/result-agent/claude-provider.js';
import { createNativeTiming } from '../src/result-agent/native-timing.js';
import { analysisOutcomeFor } from '../src/mcp/analysis-outcome.js';

let scenario, requests = 0, audit, failures;
const marker = 'SYNTHETIC_PRIVATE_PROVIDER_ECHO';
const upstream = createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const input = JSON.parse(raw); requests++;
  assert(input.messages.every((message, index) => message.role !== 'system' || index === 0));
  res.writeHead(scenario.status, { 'content-type': 'application/json' });
  if (scenario.partial) { res.flushHeaders(); res.write(scenario.body); setTimeout(() => res.destroy(), 10); }
  else res.end(scenario.body);
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const active = new Set(), finishers = new Set();
const gateway = createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  try {
    await handleClaudeInference(JSON.parse(raw), res, {
      config: { endpoint: new URL(`http://127.0.0.1:${upstream.address().port}/v1/chat/completions`), model: 'synthetic', deadlineMs: Date.now() + 5000 },
      runtimeConfig: { value: () => undefined }, check() {}, audit, timing: createNativeTiming(), requests: active, finishers,
      fail: error => failures.push(error.message),
    });
  } catch { res.writeHead(500); res.end(); }
});
await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
try {
  for (scenario of [
    { status: 400, body: JSON.stringify({ error: { message: `System message must be at the beginning. ${marker}` } }), category: 'invalid_parameter', failure: 'result_agent_http_400' },
    { status: 401, body: JSON.stringify({ error: { message: marker } }), category: 'authentication', failure: 'result_agent_http_401' },
    { status: 401, body: JSON.stringify({ error: { message: `context_length_exceeded ${marker}` } }), category: 'authentication', failure: 'result_agent_http_401' },
    { status: 403, body: marker, category: 'authentication', failure: 'result_agent_http_403' },
    { status: 403, body: '{"error":', partial: true, category: 'authentication', failure: 'result_agent_http_403' },
    { status: 400, body: '{"error":', partial: true, category: 'invalid_parameter', failure: 'result_agent_http_400' },
    { status: 413, body: JSON.stringify({ error: { message: `maximum context length is 1000 tokens, request has 1500 input tokens ${marker}` } }), category: 'context_length', failure: 'result_agent_context_budget_exceeded' },
    { status: 400, body: marker.repeat(10000), category: 'invalid_parameter', failure: 'result_agent_http_400' },
    { status: 429, body: marker, category: 'unknown' },
    { status: 503, body: marker, category: 'unknown' },
  ]) {
    requests = 0; audit = {}; failures = [];
    const response = await fetch(`http://127.0.0.1:${gateway.address().port}/v1/messages`, { method: 'POST', signal: AbortSignal.timeout(2000), body: JSON.stringify({
      model: 'synthetic', stream: true, max_tokens: 100, system: 'trusted',
      messages: [{ role: 'user', content: 'synthetic' }, { role: 'system', content: 'runtime reminder' }],
    }) });
    const body = await response.text();
    assert.equal(response.status, scenario.status);
    assert.equal(requests, 1); assert.equal(audit.httpStatus, scenario.status);
    assert.equal(audit.providerErrorCategory, scenario.category);
    assert.deepEqual(failures, scenario.failure ? [scenario.failure] : []);
    if (scenario.failure) assert.equal(analysisOutcomeFor(audit, scenario.failure).reason, scenario.category);
    assert(!body.includes(marker)); assert(!JSON.stringify(audit).includes(marker));
    assert.equal(JSON.parse(body).error.message, 'private_provider_rejected');
  }
  console.log('Claude HTTP errors: original status, safe categories/outcome, context fallback, bounded oversized errors and no provider echo passed');
} finally {
  for (const request of active) request.destroy();
  gateway.closeAllConnections(); upstream.closeAllConnections();
  await Promise.all([new Promise(resolve => gateway.close(resolve)), new Promise(resolve => upstream.close(resolve))]);
}
