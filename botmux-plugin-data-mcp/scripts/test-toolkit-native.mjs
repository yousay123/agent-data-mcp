import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {loadHostChart} from './analysis-baseline/host-chart.mjs';
const path=fileURLToPath(new URL('../src/result-agent/python',import.meta.url));
const python = process.env.DATA_MCP_TEST_PYTHON || 'python3';
const packagedPython = fileURLToPath(new URL('../dist/result-agent/python', import.meta.url));
execFileSync(python, ['-B', '-c', `import mimetypes
assert not mimetypes.knownfiles
assert mimetypes.guess_type('sample.png')[0] == 'image/png'
`], { env: { ...process.env, PYTHONPATH: packagedPython } });
const code=`import sys,json,contextlib,io\nsys.path.insert(0,${JSON.stringify(path)})\nimport dm_analysis as dm\nrows=[{'date':'2034-04-01','A':'7.2500','B':11},{'date':'2034-04-02','A':13,'B':17}]\nfor mark in ['line','bar']:\n figure=dm.chart(rows,'date',['A','B'],format='vega-lite',kind=mark)\n for form in ['spec','result']:\n  with contextlib.redirect_stdout(io.StringIO()):\n   markdown=dm.render_reply(rows=rows,chart_spec=figure['spec'] if form=='spec' else figure)\n  print(json.dumps({'mark':mark,'form':form,'markdown':markdown,'spec_json':figure['spec_json'],'plain_json':json.dumps(figure['spec'],allow_nan=False)}))\n`;
const cases=execFileSync(python,['-B','-c',code],{encoding:'utf8'}).trim().split('\n').map(JSON.parse);
assert.equal(cases.length,4);
const host=await loadHostChart(process.env.DATA_MCP_BENCHMARK_HOST_ROOT);
for(const item of cases){
 const text=item.markdown.match(/```vega-lite\n([\s\S]*?)\n```/u)?.[1];assert(text,'render_reply must emit a native chart fence');
 if (item.form==='result') assert.equal(text,item.spec_json);
 assert.deepEqual(JSON.parse(text),JSON.parse(item.plain_json));
 assert.match(item.spec_json,/"value":7\.2500[,}]/u);
 const result=host.convert(item.form==='spec'?item.plain_json:text);assert(result.ok,`${item.mark}/${item.form}: ${JSON.stringify(result)}`);const chart=result.element.chart_spec;
 assert.equal(chart.type,item.mark);assert.equal(chart.seriesField,'metric');
 assert.deepEqual(chart.data.values.map(r=>[r.dimension,r.metric,r.value]),[['2034-04-01','A',7.25],['2034-04-01','B',11],['2034-04-02','A',13],['2034-04-02','B',17]]);
}
console.log('toolkit native rendering: plain JSON and exact chart JSON both render with the expected numeric series');
