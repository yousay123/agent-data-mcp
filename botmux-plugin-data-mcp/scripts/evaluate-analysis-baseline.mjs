import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, lstatSync, existsSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { casesForSuite } from './analysis-baseline/case-suites.mjs';
import { summaryMarkdown } from './analysis-baseline/grade.mjs';
import { loadHostChart } from './analysis-baseline/host-chart.mjs';
import { acquireRunLock } from './analysis-baseline/lock.mjs';
import { openCheckpoint } from './analysis-baseline/checkpoint.mjs';
import { saveAttemptOutput } from './analysis-baseline/outputs.mjs';
import { evaluate } from './analysis-baseline/runner.mjs';
import { resolveSignedAppTestProfile, TEST_PROFILE_ALLOWED_KEYS } from '../src/mcp/signed-app-profile.js';

function selectedCases(suite, selection){
 const all=casesForSuite(suite);
 if(!selection)return all;
 const names=selection.split(','),selected=all.filter(test=>names.includes(test.id));
 if(selected.length!==names.length)throw Error('evaluation_arguments');
 return selected;
}
function options(argv){
 const result={};for(let i=0;i<argv.length;i++){
  if(!['--env-file','--app-id','--output','--run-label','--resume','--agent-revision','--suite','--host-root','--case'].includes(argv[i]))throw Error('evaluation_arguments');
  const name=argv[i].slice(2),value=argv[++i];if(!value||value.startsWith('--')||result[name])throw Error('evaluation_arguments');result[name]=value;
 }return result;
}
function configuration(path,appId){
 const stat=lstatSync(path);if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o077))throw Error('evaluation_private_config');
 const values={};for(const line of readFileSync(path,'utf8').split(/\r?\n/)){
  const m=line.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);if(!m)continue;
  let value=m[2].trim();if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))value=value.slice(1,-1);values[m[1]]=value;
 }
 const profile=resolveSignedAppTestProfile({requestLarkAppId:appId},values);
 const value=name=>profile&&TEST_PROFILE_ALLOWED_KEYS.has(name)?profile[name]||undefined:values[name]||undefined;
 const effective=Object.fromEntries([...new Set([...Object.keys(values),...Object.keys(profile||{})])].sort().filter(k=>k.startsWith('DATA_MCP_RESULT_')&&!/_(?:API_KEY|HMAC_KEY|TOKEN|PASSWORD|SECRET)$/.test(k)).map(k=>[k,value(k)??null]));
 return {testProfileSelected:profile!==undefined,value,fingerprint:createHash('sha256').update(JSON.stringify(effective)).digest('hex')};
}
function workbooks(files,python){
 const paths=files.filter(f=>/\.xlsx$/i.test(f.filename||'')).map(f=>f.path);
 if(!paths.length)return [];
 // No shell and no data-service call; inspect local synthetic artifacts only.
 return JSON.parse(execFileSync(python,['-E','-s','-B','-c',
  'import json,sys,openpyxl\nbooks=[]\nfor p in json.load(sys.stdin):\n w=openpyxl.load_workbook(p,data_only=True,read_only=True)\n books.append([[list(r) for r in s.iter_rows(values_only=True)] for s in w.worksheets]);w.close()\nprint(json.dumps(books,default=str,ensure_ascii=False))'],
  {input:JSON.stringify(paths),encoding:'utf8',timeout:30000,maxBuffer:8*1024*1024,stdio:['pipe','pipe','pipe']}));
}
try{
 if(process.argv.includes('--list')){
  const args=options(process.argv.slice(2).filter(value=>value!=='--list'));
  console.log(JSON.stringify(selectedCases(args.suite,args.case).map(({id,category,question,expected})=>({id,category,question,expected})),null,2));
 }else{
  const args=options(process.argv.slice(2));if(!args['env-file']||(!args.output&&!args.resume)||!args['app-id']||!args['agent-revision']||! /^[a-f0-9]{40}$/.test(args['agent-revision']))throw Error('evaluation_arguments');
  const cases=selectedCases(args.suite,args.case),suite=args.suite||'baseline';
  const chartValidator=suite==='multi-chart'?await loadHostChart(args['host-root']):undefined;
  const runtimeConfig=configuration(resolve(args['env-file']),args['app-id']);
  if(args.resume&&args.output)throw Error('evaluation_arguments');
  const output=resolve(args.resume||args.output);
  if(args.resume&&!existsSync(join(output,'checkpoint.json')))throw Error('evaluation_checkpoint_missing');
  mkdirSync(output,{recursive:true,mode:0o700});
  if(!lstatSync(output).isDirectory()||(lstatSync(output).mode&0o077)!==0)throw Error('evaluation_private_output');
  const folder=args.resume?output:mkdtempSync(join(output,'baseline-')),scratch=join(folder,'scratch');
  const lease=await acquireRunLock(folder,runtimeConfig.value('DATA_MCP_RESULT_CLI_PYTHON')||'python3');
  try{
  const entry=fileURLToPath(new URL('../src/mcp/run-result-agent.js',import.meta.url));
  const modelConfig=Object.fromEntries(['DATA_MCP_RESULT_CLI_KIND','DATA_MCP_RESULT_MODEL','DATA_MCP_RESULT_MODEL_MAX_TOKENS','DATA_MCP_RESULT_MODEL_ENABLE_THINKING','DATA_MCP_RESULT_MODEL_TEMPERATURE','DATA_MCP_RESULT_MODEL_MAX_CONCURRENCY','DATA_MCP_RESULT_CHUNKING'].map(k=>[k,runtimeConfig.value(k)||null]));
  let evaluatorRevision;try{evaluatorRevision=execFileSync('git',['-C',fileURLToPath(new URL('..',import.meta.url)),'rev-parse','HEAD'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();}catch{evaluatorRevision='unversioned';}
  const codeHash=createHash('sha256');
  const hashCode=(url,prefix='')=>{
   for(const file of readdirSync(url,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name,'en'))){
    const name=prefix+file.name,next=new URL(file.name+(file.isDirectory()?'/':''),url);
    if(file.isDirectory())hashCode(next,name+'/');
    else if(file.isFile()&&/\.(?:js|mjs|py)$/.test(file.name))codeHash.update(name+'\0').update(readFileSync(next));
   }
  };
  hashCode(new URL('../src/result-agent/',import.meta.url),'runtime/');
  hashCode(new URL('./analysis-baseline/',import.meta.url),'evaluation/');
  for(const p of ['../src/mcp/run-result-agent.js','../src/mcp/result-agent-client.js','../src/mcp/signed-app-profile.js','./evaluate-analysis-baseline.mjs'])codeHash.update(p+'\0').update(readFileSync(new URL(p,import.meta.url)));
  const runtimeHash=codeHash.digest('hex');
  const signature=createHash('sha256').update(JSON.stringify({cases,modelConfig,configFingerprint:runtimeConfig.fingerprint,agentRevision:args['agent-revision'],runtimeHash,...(chartValidator?{hostChartFingerprint:chartValidator.fingerprint}:{})})).digest('hex');
  let metadata={schemaVersion:1,signature,evaluatorRevision,runtimeHash,configFingerprint:runtimeConfig.fingerprint,agentRevision:args['agent-revision'],modelConfig,runLabel:args['run-label']||suite,suite,...(chartValidator?{hostChartFingerprint:chartValidator.fingerprint}:{}),startedAt:new Date().toISOString(),repeats:3,caseCount:cases.length,
   entryHash:createHash('sha256').update(readFileSync(entry)).digest('hex'),
   protocol:'same runResultAgent / numeric verification on / no host tool or delivery',
   cliKind:runtimeConfig.value('DATA_MCP_RESULT_CLI_KIND')||'codex'};
  const checkpoint=openCheckpoint(folder,metadata,cases);metadata=checkpoint.metadata;
  rmSync(scratch,{recursive:true,force:true});mkdirSync(scratch,{mode:0o700});checkpoint.save(checkpoint.previous);
  try{
   const report=await evaluate({runtimeConfig,pluginHome:scratch,cases,chartValidator,previous:checkpoint.previous,
    caseHome(test,repeat){const path=join(scratch,test.id+'-'+repeat);mkdirSync(path,{mode:0o700});return path;},
    retainOutput:(test,repeat,output)=>saveAttemptOutput(folder,test,repeat,output),
    readWorkbooks:files=>workbooks(files,runtimeConfig.value('DATA_MCP_RESULT_CLI_PYTHON')||'python3'),
    onRecord(record,records){checkpoint.save(records);console.log(JSON.stringify(record));}});
   metadata.observedModels=[...new Set(report.records.map(r=>r.responseModel).filter(Boolean))];
   writeFileSync(join(folder,'summary.json'),JSON.stringify({metadata,summary:report.summary},null,2)+'\n',{mode:0o600});
   writeFileSync(join(folder,'summary.md'),summaryMarkdown(report.summary),{mode:0o600});
   console.log(JSON.stringify({completed:true,runs:report.records.length,summary:report.summary}));
  }finally{rmSync(scratch,{recursive:true,force:true});}
  }finally{lease.release();}
 }
}catch(error){
 const code=/^evaluation_[a-z_]+$/.test(error?.message)?error.message:'analysis_baseline_failed';
 console.error(code+': check private configuration, CLI/Python runtime and local output directory; raw model text is not printed');process.exitCode=1;
}
