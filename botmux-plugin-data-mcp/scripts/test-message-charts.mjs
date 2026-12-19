import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareMessageCharts } from '../src/result-agent/message-charts.js';
import { prepareHostResultDelivery } from '../src/mcp/host-result-delivery.js';
import { deliverDirectLarkReply } from '../src/mcp/direct-lark-reply.js';
import { verifyQuantitativeCandidate, assertQuantitativeSeal, appendQuantitativeStorageNotice, sealQuantitativeResult } from '../src/result-agent/quantitative-verification.js';
import { installFakeBotmux } from './test-botmux-fixture.mjs';

// Independent rows and integer progression, never copied from query results.
const syntheticSpec = (count, padding = '') => ({
  data: { values: Array.from({ length: count }, (_, index) => ({
    label: 'Synthetic-' + index + padding, value: index * 11 + 7,
  })) },
  mark: 'line', encoding: { x: { field: 'label' }, y: { field: 'value' } },
});
const asChart = (spec, pretty = false) => '```vega-lite\n' + JSON.stringify(spec, null, pretty ? 4 : 0) + '\n```';
const narrative = '合成正文与结论保留。';
const compressible = narrative + '\n\n' + asChart(syntheticSpec(256), true);
assert(Buffer.byteLength(compressible) > 20_000);
const tooLarge = narrative + '\n\n' + asChart(syntheticSpec(256, 'z'.repeat(100)));
assert(Buffer.byteLength(tooLarge) > 20_000);
const extract = text => text.match(/```vega-lite\n([\s\S]*?)\n```/u)?.[1];
const root = mkdtempSync(join(tmpdir(), 'message-charts-')), log = join(root, 'sends.jsonl');
const home = join(root, 'home'); mkdirSync(join(home, 'outbound'), { recursive: true });
const before = { ...process.env };
Object.assign(process.env, installFakeBotmux(root).env({ FAKE_BOTMUX_LOG: log }));
delete process.env.FAKE_BOTMUX_FAIL; delete process.env.FAKE_BOTMUX_FILE_RESULT;
const caller = { requestLarkAppId: 'cli_synthetic', senderType: 'user', turnId: 'om_chart',
  source: 'gateway_meta', requestUserUnionId: 'on_synthetic', hostCapabilities: ['result_delivery_receipt_only_v1'] };
try {
  for (const [name, markdown, reason] of [
    ['compressed', compressible, undefined], ['oversize', tooLarge, '数据点过多'],
  ]) {
    const result = prepareHostResultDelivery(caller, { deliveryId: `data-result-${randomUUID()}`, markdown }, home);
    const hostText = result._meta.botmuxHostDelivery.markdown;
    assert(hostText.includes(narrative)); assert(Buffer.byteLength(hostText) <= 20_000);
    assert(!JSON.stringify(result.content).includes(narrative));
    if (!reason) assert.deepEqual(JSON.parse(extract(hostText)), syntheticSpec(256));
    else { assert(!extract(hostText)); assert(hostText.includes('图表' + reason + '，未展示，可让我导出 Excel。')); }
    const receipt = await deliverDirectLarkReply({ ...caller, turnId: 'om_chart_' + name }, { markdown }, home);
    assert(receipt.delivered);
    const sends = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
      .filter(row => row.args[0] === 'send' && row.args.includes('om_chart_' + name));
    assert.equal(sends.length, 1); assert.equal(sends[0].content, hostText);
  }
  const small = asChart(syntheticSpec(2));
  const mixed = prepareMessageCharts(narrative + '\n' + small + '\n' + tooLarge);
  assert(mixed.includes(small)); assert(mixed.includes(narrative)); assert(mixed.includes('数据点过多'));
  // Format support belongs to the host: preserve opaque valid JSON and
  // malformed/incomplete blocks instead of replacing them with plugin notices.
  const opaque = { layer: [{ future_host_feature: true }] };
  assert.deepEqual(JSON.parse(extract(prepareMessageCharts(asChart(opaque, true)))), opaque);
  for (const authored of ['```vega-lite\n{ "data": [ broken JSON ] }\n```', '```vega-lite\n{ "unfinished":']) {
    assert.equal(prepareMessageCharts(authored), authored);
  }
  const exactInteger = String(2n ** 53n + 1n);
  const precisionSpec = JSON.stringify(syntheticSpec(1), null, 4).replace('7', exactInteger);
  assert(prepareMessageCharts('```vega-lite\n' + precisionSpec + '\n```').includes(exactInteger), 'compaction must preserve raw numeric tokens');
  const exactDecimal = '0.' + Array.from({length: 24}, (_, index) => (index % 9) + 1).join('');
  assert(prepareMessageCharts('```vega-lite\n' + precisionSpec.replace(exactInteger, exactDecimal) + '\n```').includes(exactDecimal));
  const escaped = syntheticSpec(1, ' white space "quoted" \\ slash ');
  assert.deepEqual(JSON.parse(extract(prepareMessageCharts(asChart(escaped, true)))), escaped);
  const exampleCode = '````markdown\n' + asChart(syntheticSpec(2), true) + '\n````';
  assert.equal(prepareMessageCharts(exampleCode), exampleCode, 'chart examples inside ordinary code are untouched');
  assert(extract(prepareMessageCharts(asChart(syntheticSpec(2), true).replaceAll('```', '~~~'))));
  const expectedCompact = prepareMessageCharts(compressible);
  assert.equal(prepareMessageCharts(expectedCompact), expectedCompact);
  // An incomplete-result notice can push a fitting chart over the byte budget. Recover
  // before sealing so the actual host envelope remains the sealed Markdown.
  const prefix = '合计 42.25。\n' + 'x'.repeat(20_000 - Buffer.byteLength(expectedCompact) - 30) + '\n';
  const nearLimit = prefix + expectedCompact;
  assert(Buffer.byteLength(nearLimit) < 20_000);
  const envelope = { manifest: { columns: ['value'] }, rows: [{ value: '42.25' }] };
  const verified = await verifyQuantitativeCandidate({ candidate: nearLimit, envelope, source: Buffer.from(JSON.stringify(envelope)),
    files: [], python: process.env.DATA_MCP_TEST_PYTHON || 'python3', deadlineMs: Date.now() + 15000 });
  assertQuantitativeSeal(verified); assert(verified.markdown.includes('42.25')); assert(extract(verified.markdown), 'a complete result no longer gains a positive footer that displaces its chart');
  const incompleteEnvelope = { ...envelope, manifest: { ...envelope.manifest, truncated: true } };
  const incomplete = await verifyQuantitativeCandidate({ candidate: nearLimit, envelope: incompleteEnvelope, source: Buffer.from(JSON.stringify(incompleteEnvelope)),
    files: [], python: process.env.DATA_MCP_TEST_PYTHON || 'python3', deadlineMs: Date.now() + 15000 });
  assertQuantitativeSeal(incomplete); assert(!extract(incomplete.markdown)); assert(incomplete.markdown.includes('结果不完整'));
  const sealedText = prepareHostResultDelivery(caller, { deliveryId: `data-result-${randomUUID()}`, markdown: verified.markdown }, home)._meta.botmuxHostDelivery.markdown;
  assert.equal(sealedText, verified.markdown);
  appendQuantitativeStorageNotice(verified); assertQuantitativeSeal(verified);
  const storageText = 'x'.repeat(20_000 - Buffer.byteLength(expectedCompact) - 15) + '\n' + expectedCompact;
  const stored = { markdown: storageText, files: [], quantitativeSeal: sealQuantitativeResult(storageText, [], Buffer.from('synthetic'), 'not_applicable') };
  assert(extract(stored.markdown)); appendQuantitativeStorageNotice(stored);
  assert(!extract(stored.markdown)); assert(stored.markdown.includes(narrative)); assertQuantitativeSeal(stored);
  assert.equal(prepareHostResultDelivery(caller, { deliveryId: `data-result-${randomUUID()}`, markdown: stored.markdown }, home)._meta.botmuxHostDelivery.markdown, stored.markdown);
  console.log('direct/protected chart delivery: lossless compaction, chart-only recovery, opaque host formats, one send and numeric seal passed');
} finally {
  for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
  Object.assign(process.env, before); rmSync(root, { recursive: true, force: true });
}
