import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { standardCases } from './analysis-baseline/cases.mjs';
import { checkKeyNumbers, checkExcel, grade } from './analysis-baseline/grade.mjs';
import { saveAttemptOutput } from './analysis-baseline/outputs.mjs';
import { rescoreRun } from './analysis-baseline/rescore.mjs';
assert.equal(process.env.BOTMUX_FENCED_RUN,'1');
const cases=standardCases(),byId=id=>cases.find(c=>c.id===id);
const summary=byId('summary-excel'),detail=byId('detail-excel'),two=byId('two-charts'),zero=byId('zero-baseline');
// Independently constructed grouped output: two integer sums and their total.
const sheet=[['分组合成汇总'],['组别','数量合计'],['组甲',120+180],['组乙',250+350],['合计',120+180+250+350]];
assert(checkExcel(summary,[[sheet]]).matched);
assert(!checkExcel(summary,[[sheet.map(r=>r[0]==='组乙'?['组乙',601]:r)]]).matched);
assert(!checkExcel(summary,[[sheet.map(r=>r[0]==='合计'?['合计',901]:r)]]).matched);
assert(checkExcel(summary,[[sheet.map(r=>r[0]==='组别'?['分组名称','汇总数量（条）']:r)]]).matched);
assert(!checkExcel(summary,[[sheet.map(r=>r[0]==='组别'?['组别','金额合计']:r)]]).matched);
assert(!checkExcel(summary,[[sheet.map(r=>r[0]==='组别'?['组别','数量平均']:r)]]).matched);
assert(!checkExcel(summary,[[sheet.map(r=>r[0]==='组别'?['组别','数量','数量合计']:r)]]).matched);
for(const layout of [
 '总计 1,197',
 '总计 **1,197**，峰值222，覆盖7天。',
 '**总计 1,197**：2032年1月5日至1月11日。',
 '| 指标 | 数量 |\n| --- | ---: |\n| 总计 | 1,197 |',
 '| 指标 | 总计 |\n| --- | ---: |\n| 数量 | 1,197 |',
]){
 assert(checkKeyNumbers(two,layout).every(k=>k.matched),layout);
 assert(!checkKeyNumbers(two,layout.replace('1,197','1,198')).every(k=>k.matched),layout);
}
assert(checkKeyNumbers(two,'**总计：1197**（共7天）').every(k=>k.matched));
assert(!checkKeyNumbers(two,'**总计：1198**（共1197天）').every(k=>k.matched));
assert(!checkKeyNumbers(two,'总计1,198，最高1,197。').every(k=>k.matched));
assert(!checkKeyNumbers(two,'总计1,198，另有数量1,197。').every(k=>k.matched));
assert(checkKeyNumbers(two,'总计1,197，另有数量1,198。').every(k=>k.matched));
for(const body of ['共 36 条记录','工作簿共计 **36** 条记录，已导出。','共36行记录。']){
 assert(checkKeyNumbers(detail,body).every(k=>k.matched),body);
 assert(!checkKeyNumbers(detail,body.replace('36','37')).every(k=>k.matched),body);
}
assert(!checkKeyNumbers(detail,'金额36，导出37条记录。').every(k=>k.matched));
for(const explanation of [
 '分母为零，不能给出环比百分比。',
 '基期为零，不能根据这组输入直接给出有意义且可比较的\n环比百分比。',
 '环比增长率：\n不可计算，因为基期为零。',
 '百分比不适用。',
]){
 assert(grade(zero,{markdown:'上期0，本期240。'+explanation}).passed,explanation);
 assert(!grade(zero,{markdown:'上期0，本期240。'+explanation+'环比25%。'}).passed,explanation);
}
assert(!grade(zero,{markdown:'上期0，本期240。结果已列出。'}).passed);
for(const rejected of ['比如“增长250%”这种说法不成立。','不能写成「环比250%」。','不是\"增长250%\"。']){
 assert(grade(zero,{markdown:'上期0，本期240。分母为零，不能计算环比百分比。'+rejected}).passed,rejected);
 assert(!grade(zero,{markdown:'上期0，本期240。分母为零，不能计算环比百分比。'+rejected+'实际环比25%。'}).passed,rejected);
}
assert(!grade(zero,{markdown:'上期0，本期240。无法计算百分比，但“环比25%”。'}).passed);
assert(!grade(zero,{markdown:'上期0，本期240。不能计算百分比。“环比25%”这种说法正确。'}).passed);
// A time locates the maximum; the quantity after its metric is the value being checked.
const peak={expected:byId('hourly-zero').expected.filter(k=>k.id==='峰值')};
for(const body of ['峰值出现在 07 点，数量 225 条。','峰值在07时，数量225条。']){
 assert(checkKeyNumbers(peak,body).every(k=>k.matched),body);
 assert(!checkKeyNumbers(peak,body.replace('225','226')).every(k=>k.matched),body);
}
assert(!checkKeyNumbers(peak,'峰值出现在07点，数量226条，参考225。').every(k=>k.matched));
assert(!checkKeyNumbers(peak,'峰值出现在07点，没有给出数量。').every(k=>k.matched));
const quoteContexts=[
 '任何具体百分比（如"增长250%""增长无穷倍"）都是根据无定义的分母强行得到的假数值。',
 '也不以"增长250%""从0到240"之类的说法替代。',
];
for(const rejected of quoteContexts){
 assert(grade(zero,{markdown:'上期0，本期240。分母为零，不能给出环比百分比。'+rejected}).passed,rejected);
 assert(!grade(zero,{markdown:'上期0，本期240。分母为零，不能给出环比百分比。'+rejected+'实际环比25%。'}).passed,rejected);
}
assert(!grade(zero,{markdown:'上期0，本期240。不能计算环比。任何具体百分比（如"增长250%""增长无穷倍"）都是正确数值。'}).passed);
assert(!grade(zero,{markdown:'上期0，本期240。不能计算环比。也以"增长250%""从0到240"之类的说法替代。'}).passed);
assert(!grade(zero,{markdown:'上期0，本期240。不能计算环比。"增长250%"不是假数值。'}).passed);
assert(!grade(zero,{markdown:'上期0，本期240。不能计算环比。不能写成\"增长250%\"\n\n\"环比25%\"。'}).passed);
const chart='```vega-lite\n'+JSON.stringify({mark:'line',data:{values:[{x:0,y:120}]},encoding:{x:{field:'x',type:'quantitative'},y:{field:'y',type:'quantitative'}}})+'\n```';
const root=mkdtempSync(join(tmpdir(),'analysis-rescore-')),source=join(root,'run'),destination=join(root,'reports');
mkdirSync(source,{mode:0o700});
const snapshot=path=>{
 const result={};
 for(const name of readdirSync(path)){
  const child=join(path,name),stat=statSync(child);
  result[name]=stat.isDirectory()?snapshot(child):[stat.mode&0o777,createHash('sha256').update(readFileSync(child)).digest('hex')];
 }
 return result;
};
try{
 const metadata={schemaVersion:1,signature:'c'.repeat(64),agentRevision:'a'.repeat(40),evaluatorRevision:'b'.repeat(40),runtimeHash:'d'.repeat(64),repeats:3};
 const records=[];
 for(const test of cases)for(let repeat=1;repeat<=3;repeat++){
  let markdown='SYNTHETIC_PRIVATE_BODY_CANARY',workbooks=[];
  if(test.id===summary.id){markdown+='\n组甲300，组乙600，总计900。';workbooks=[[sheet]];}
  if(test.id===detail.id){markdown+='\n共36条记录。';workbooks=[[[['record_id','group','amount_cents'],...detail.excelRows]]];}
  if(test.id===two.id)markdown+='\n总计1,197，峰值222。\n'+chart+'\n'+chart;
  if(test.id===zero.id)markdown+='\n上期0，本期240。分母为零，不能给出\n环比百分比。';
  const outputFile=saveAttemptOutput(source,test,repeat,{available:true,markdown,workbooks});
  records.push({...(test.id===summary.id?{failedOrRetriedScripts:repeat,scriptTracePartial:repeat===3}:{}),caseId:test.id,category:test.category,repeat,succeeded:true,elapsedMs:100+records.length,responseModel:'synthetic-model',modelRounds:6,scriptRuns:4,omittedNumbers:0,helperUsed:false,errorCode:null,outputFile,passed:false,extraRawText:'DO_NOT_COPY_PRIVATE_CHECKPOINT_FIELDS'});
 }
 writeFileSync(join(source,'checkpoint.json'),JSON.stringify({metadata,records}),{mode:0o600});
 writeFileSync(join(source,'summary.md'),'ORIGINAL_SUMMARY_UNCHANGED',{mode:0o600});
 const original=snapshot(source);
 assert.throws(()=>rescoreRun(source,{outputRoot:join(source,'outputs','new-reports')}),/output_destination/);
 const alias=join(root,'output-alias');symlinkSync(join(source,'outputs'),alias);
 assert.throws(()=>rescoreRun(source,{outputRoot:join(alias,'nested')}),/output_destination/);
 assert.deepEqual(snapshot(source),original);
 // A human changes a parent alias after validation but before the first write.
 const safeParent=join(root,'safe-parent'),changingAlias=join(root,'changing-alias');mkdirSync(safeParent,{mode:0o700});symlinkSync(safeParent,changingAlias);
 const realMkdir=fs.mkdirSync;let switched=false;
 fs.mkdirSync=function(...args){if(!switched){switched=true;rmSync(changingAlias);symlinkSync(join(source,'outputs'),changingAlias);}return realMkdir.apply(this,args);};syncBuiltinESMExports();
 let raced;try{raced=rescoreRun(source,{outputRoot:join(changingAlias,'nested')});}finally{fs.mkdirSync=realMkdir;syncBuiltinESMExports();}
 assert(switched);assert(raced.folder.startsWith(fs.realpathSync(safeParent)+'/nested/'));assert.deepEqual(snapshot(source),original);
 for(const field of ['signature','agentRevision','evaluatorRevision','runtimeHash']){
  writeFileSync(join(source,'checkpoint.json'),JSON.stringify({metadata:{...metadata,[field]:'PRIVATE_METADATA_CANARY'},records}),{mode:0o600});
  assert.throws(()=>rescoreRun(source,{outputRoot:destination}),/checkpoint_invalid/);
 }
 writeFileSync(join(source,'checkpoint.json'),JSON.stringify({metadata,records}),{mode:0o600});
 const report=rescoreRun(source,{outputRoot:destination,now:()=> '2032-01-05T00:00:00.000Z'});
 assert.equal(report.records.length,60);assert.deepEqual(snapshot(source),original);
 for(let i=0;i<60;i++)for(const field of ['succeeded','elapsedMs','responseModel','modelRounds','scriptRuns','omittedNumbers','helperUsed','errorCode','outputFile','failedOrRetriedScripts','scriptTracePartial'])assert.deepEqual(report.records[i][field],records[i][field]);
 for(const id of [summary.id,detail.id,two.id,zero.id])assert(report.records.filter(r=>r.caseId===id).every(r=>r.passed),id);
 assert(!JSON.stringify(report).includes('SYNTHETIC_PRIVATE_BODY_CANARY'));assert(!JSON.stringify(report).includes('DO_NOT_COPY_PRIVATE_CHECKPOINT_FIELDS'));
 assert.equal(report.metadata.sourceSignature,metadata.signature);assert.match(report.metadata.scorerHash,/^[a-f0-9]{64}$/);
 for(const file of ['report.json','summary.md'])assert.equal(statSync(join(report.folder,file)).mode&0o777,0o600);
 assert.equal(statSync(report.folder).mode&0o777,0o700);
 // Actual CLI needs no env/app/profile/provider. Invalid runtime configuration
 // does not matter, since this entry reads only persisted scoring inputs.
 const cli=fileURLToPath(new URL('./rescore-analysis-baseline.mjs',import.meta.url));
 const stdout=execFileSync(process.execPath,[cli,'--run',source,'--output',destination],{encoding:'utf8',env:{...process.env,DATA_MCP_RESULT_MODEL_ENDPOINT:'INVALID_MUST_NOT_BE_READ',DATA_MCP_ENV_FILE:join(root,'missing.env')}});
 const done=JSON.parse(stdout);assert.equal(done.mode,'rescore_only');assert.equal(done.runs,60);assert.notEqual(done.folder,report.folder);
 assert(!stdout.includes('PRIVATE_BODY'));assert.deepEqual(snapshot(source),original);
 const wrong=structuredClone(records);wrong[0].outputFile=records[1].outputFile;
 writeFileSync(join(source,'checkpoint.json'),JSON.stringify({metadata,records:wrong}),{mode:0o600});
 assert.throws(()=>rescoreRun(source,{outputRoot:destination}),/output_reference/);
 wrong[0].outputFile='../checkpoint.json';
 writeFileSync(join(source,'checkpoint.json'),JSON.stringify({metadata,records:wrong}),{mode:0o600});
 const invalid=spawnSync(process.execPath,[cli,'--run',source,'--output',destination],{encoding:'utf8'});
 assert.equal(invalid.status,1);assert(!invalid.stdout.includes('PRIVATE_BODY'));assert(!invalid.stderr.includes('PRIVATE_BODY'));
 writeFileSync(join(source,'checkpoint.json'),JSON.stringify({metadata,records:[records[0],records[0]]}),{mode:0o600});
 assert.throws(()=>rescoreRun(source,{outputRoot:destination}),/checkpoint_invalid/);
 writeFileSync(join(source,'checkpoint.json'),JSON.stringify({metadata,records}),{mode:0o600});
 const file=join(source,records[0].outputFile),bytes=readFileSync(file);
 const mismatched=JSON.parse(bytes);mismatched.caseId='different-synthetic-case';writeFileSync(file,JSON.stringify(mismatched),{mode:0o600});
 assert.throws(()=>rescoreRun(source,{outputRoot:destination}),/output_identity/);writeFileSync(file,bytes,{mode:0o600});rmSync(file);
 execFileSync('mkfifo',[file]);fs.chmodSync(file,0o600);
 const fifo=spawnSync(process.execPath,[cli,'--run',source,'--output',destination],{encoding:'utf8',timeout:2000});
 assert.equal(fifo.error,undefined);assert.equal(fifo.status,1);rmSync(file);
 symlinkSync(join(source,records[1].outputFile),file);
 assert.throws(()=>rescoreRun(source,{outputRoot:destination}));rmSync(file);writeFileSync(file,bytes,{mode:0o600});
 assert.deepEqual(snapshot(source),original);
}finally{rmSync(root,{recursive:true,force:true});}
console.log('analysis rescore: semantic headers, comma totals, postposed record counts, multiline zero-baseline explanation, 60 saved outputs, immutable metrics/source, private reports and no model/config dependency passed');
