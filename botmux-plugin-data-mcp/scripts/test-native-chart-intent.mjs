import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runNativeResultTask, UNREQUESTED_CHART_INSTRUCTION, SOURCE_UNIT_INSTRUCTION, MESSAGE_CHART_INSTRUCTION } from '../src/result-agent/native-cli.js';
import { assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
import { COMPUTED_DESCRIPTION_INSTRUCTION } from '../src/result-agent/verification-guide.js';
import { prepareCardText } from '../src/mcp/direct-lark-reply.js';

// Exercise the real CLI task-input boundary with independent synthetic text.
// This proves instruction delivery, not whether a real model follows it.
const root = mkdtempSync(join(tmpdir(), 'native-chart-intent-'));
const replayChart = "```vega-lite\n{\"mark\":\"line\",\"data\":{\"values\":[{\"group\":\"Synthetic A\",\"value\":4},{\"group\":\"Synthetic B\",\"value\":6}]},\"encoding\":{\"x\":{\"field\":\"group\",\"type\":\"nominal\"},\"y\":{\"field\":\"value\",\"type\":\"quantitative\"}}}\n```";
const capture = join(root, 'prompt.txt');
const spec = padding => ({ data: { values: Array.from({ length: 256 }, (_, i) => ({ label: 'Synthetic-' + i + padding, value: i * 11 + 7 })) },
  mark: 'line', encoding: { x: { field: 'label' }, y: { field: 'value' } } });
const cleanStyled=spec('');const styled=structuredClone(cleanStyled);styled.width=500;styled.data.name='synthetic';styled.encoding.x.axis={grid:false};styled.encoding.xOffset={field:'metric'};
const chartCases = [
  {name:'styles',spec:{path:null,skipped:[],warnings:[],spec:styled},expectedSpec:cleanStyled,styleAudit:{width:1,'data.name':1,'encoding.axis':1,'encoding.xOffset':1,'result.spec':1}},
  { name: 'compact', spec: spec('') },
  { name: 'oversize', spec: spec('z'.repeat(100)), reason: '数据点过多' },
  { name: 'omission', spec: spec(''), omitted: true },
].map(item => ({ ...item, markdown: '合计 42.25。合成结论保留。\n\n'
  + (item.omitted ? '错值 ' + ((97 * 101 + 13) / 100).toFixed(2) + ' 元。\n\n### 合成趋势\n\n' : '')
  + '```vega-lite\n' + JSON.stringify(item.spec, null, 4) + '\n```'
  + (item.omitted ? '\n\n错值 ' + ((97 * 101 + 13) / 100).toFixed(2) + ' 元。图后说明。' : '') }));
const cli = join(root, 'synthetic-cli');
writeFileSync(cli, `#!/usr/bin/env node
const readline = require('node:readline');
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({input:process.stdin}).on('line', line => {
 const p = JSON.parse(line);
 if(p.id!==undefined)send({id:p.id,result:p.method==='thread/start'?{thread:{id:'synthetic-thread'}}:p.method==='turn/start'?{turn:{id:'synthetic-turn'}}:{}});
 if(p.method==='turn/start'){
  require('node:fs').writeFileSync(${JSON.stringify(capture)},p.params.input[0].text);
  const replay=${JSON.stringify(chartCases)}.find(item=>p.params.input[0].text.includes('User request: Chart case '+item.name+'.'));
  send({method:'item/completed',params:{item:{type:'agentMessage',text:replay ? replay.markdown : p.params.input[0].text.includes('User request: Replay synthetic chart.') ? ${JSON.stringify(replayChart)} : p.params.input[0].text}}});
  send({method:'turn/completed',params:{turn:{status:'completed'}}});
 }
});`, { mode: 0o700 });
try {
  for (const numericVerification of [false, true]) for (const outputs of [['analysis'], ['analysis', 'chart']]) {
    for (const question of ['Summarize the synthetic result.', 'Draw a chart of the synthetic result.', 'Draw two line charts of the synthetic result.']) {
      const result = await runNativeResultTask({ pluginHome: join(root, 'plugin'), taskId: randomUUID(),
        config: { endpoint: new URL('http://127.0.0.1:1'), model: 'synthetic', deadlineMs: Date.now() + 10000 },
        numericVerification, envelope: { manifest: { row_count: 0, columns: [] }, rows: [] }, question, outputs,
        runtimeConfig: { value: key => key === 'DATA_MCP_RESULT_CLI_BIN' ? cli : undefined },
        validateNarrative() {} });
      const prompt = readFileSync(capture, 'utf8');
      assert(prompt.includes('First check whether dm_analysis covers the requested work;'), 'actual model input asks the model to assess the toolkit first');
      assert(prompt.indexOf('First check whether dm_analysis')<prompt.indexOf('Follow the user request.'), 'toolkit assessment and API map precede the general analysis instructions');
      assert.equal(prompt.includes(UNREQUESTED_CHART_INSTRUCTION), !outputs.includes('chart'),
        'conditional chart guidance must depend on the requested chart category');
      assert(prompt.includes(`User request: ${question}`), 'original chart requests must remain available to the model');
      assert(prompt.includes(SOURCE_UNIT_INSTRUCTION), 'the actual CLI task must carry source-unit guidance regardless of requested chart outputs');
      assert.match(prompt, /Describe the measurement basis in business language: business data category, time range and time zone, counting method and filters\./u,
        'actual CLI task must describe the business measurement basis');
      assert.match(prompt, /Omit cluster or engine names, table priorities, snapshot partitions and processing details such as files, processing steps, returned row counts or truncation; system notices report incomplete or truncated results\./u,
        'actual CLI task must leave processing and completeness details to system notices');
      assert.match(prompt, /When the user explicitly requests charts, prefer native interactive charts \(Vega-Lite\)/u);
      assert.doesNotMatch(prompt, /native interactive charts \(Vega-Lite\) by default/u,
        'actual CLI task must not request charts by default');
      assert.match(prompt, /images only when explicitly requested or the native format cannot express the result/u);
      assert.match(prompt, /Narrative counts and comparisons must come from actual computation outputs/u);
      assert.match(prompt, /not from mental inspection/u);
      assert(prompt.includes(MESSAGE_CHART_INSTRUCTION), 'actual CLI task prefers native Vega-Lite for requested charts with two raster exceptions');
      assert.match(prompt, /single mark \(line, bar, point\/circle, area or arc\/pie\), inline values and at most 500 points; do not use layer/u);
      assert.match(prompt, /Encoding channels may contain only field, type and title; omit axis, sort, scale and legend styling, and use a single mark\./u,
        'actual CLI task must describe the host encoding subset with verification on or off');
      assert.match(prompt, /By default, answer the question with one table in the main body and a line explaining the measurement basis\./u,
        'actual CLI task must default to a table');
      assert.match(prompt, /Add charts only when the user explicitly requests them, following the requested number and types\./u,
        'actual CLI task must honor the requested chart count and types');
      assert.doesNotMatch(prompt, /at most one chart or one table/u,
        'actual CLI task must not cap explicitly requested charts at one');
      assert.match(prompt, /Put detailed rows and other breakdowns in an Excel attachment or a collapsible section instead of listing them throughout the main body; follow explicit user requests to list everything\./u,
        'actual CLI task must move details out of the main body while respecting explicit exhaustive requests');
      assert(prompt.includes(COMPUTED_DESCRIPTION_INSTRUCTION), 'actual CLI task requires calculated counts and comparisons with verification on or off');
      assert.equal(result.files.length, 0);
    }
  }
  for (const numericVerification of [false, true]) {
    const result = await runNativeResultTask({ pluginHome: join(root, 'plugin'), taskId: randomUUID(),
      config: { endpoint: new URL('http://127.0.0.1:1'), model: 'synthetic', deadlineMs: Date.now() + 10000 },
      envelope: { manifest: { row_count: 0, columns: [] }, rows: [] },
      question: 'Replay synthetic chart.', outputs: ['analysis', 'chart'], numericVerification,
      runtimeConfig: { value: key => key === 'DATA_MCP_RESULT_CLI_BIN' ? cli : undefined }, validateNarrative() {} });
    assert(result.markdown.includes(replayChart), 'recorded native chart protocol survives delivery intact');
    assert(result.artifactTypes.includes('chart'));
    assert.equal(result.files.length, 0, 'native chart replay does not synthesize a raster attachment');
  }
  for (const numericVerification of [false, true]) for (const item of chartCases) {
    const result = await runNativeResultTask({ pluginHome: join(root, 'plugin'), taskId: randomUUID(),
      config: { endpoint: new URL('http://127.0.0.1:1'), model: 'synthetic', deadlineMs: Date.now() + 15000 },
      envelope: { manifest: { row_count: 1, columns: ['value'] }, rows: [{ value: '42.25' }] },
      question: 'Chart case ' + item.name + '.', outputs: ['analysis', 'chart'], numericVerification,
      runtimeConfig: { value: key => key === 'DATA_MCP_RESULT_CLI_BIN' ? cli : key === 'DATA_MCP_RESULT_CLI_PYTHON' ? process.env.DATA_MCP_TEST_PYTHON || 'python3' : undefined }, validateNarrative() {} });
    assert(result.markdown.includes('合计 42.25。合成结论保留。'));
    if (item.reason) {
      assert(result.markdown.includes(item.reason)); assert(!result.markdown.includes('```vega-lite'));
      assert(!result.artifactTypes.includes('chart'));
    } else {
      const body = result.markdown.match(/```vega-lite\n([\s\S]*?)\n```/u)?.[1];
      assert.deepEqual(JSON.parse(body), item.expectedSpec||item.spec); if(item.styleAudit)assert.deepEqual(result.audit.chartStyleRemovals,item.styleAudit); assert(Buffer.byteLength(result.markdown) <= 20_000);
    }
    if (numericVerification) { assert(result.quantitativeSeal); assertQuantitativeSeal(result); }
    if (item.omitted && numericVerification) {
      assert(!result.markdown.includes(((97 * 101 + 13) / 100).toFixed(2)));
      const prepared = prepareCardText(result.markdown);
      assert(prepared.text.includes('### 合成趋势\n\n```vega-lite\n'),
        'numeric omission followed by card preparation must keep the chart opening fence on its own line');
      assert(prepared.text.includes('\n```\n\n图后说明。'),
        'numeric omission followed by card preparation must keep prose separate from the closing fence');
      const body = prepared.text.match(/^```vega-lite\n([\s\S]*?)\n```$/mu)?.[1];
      assert(body, 'card preparation must retain a complete chart fence after numeric checking');
      assert.deepEqual(JSON.parse(body), item.spec);
    }
  }
  console.log('chart task instructions: absent chart category adds conditional guidance, explicit chart category unchanged; original request retained');
} finally { rmSync(root, { recursive: true, force: true }); }
