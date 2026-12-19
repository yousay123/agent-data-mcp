import { constants, openSync, closeSync, fstatSync, readFileSync, lstatSync, existsSync, realpathSync, mkdirSync, mkdtempSync, writeFileSync, fchmodSync, fsyncSync, renameSync } from 'node:fs';
import { resolve, join, dirname, basename, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { casesForSuite } from './case-suites.mjs';
import { grade, summarize, summaryMarkdown } from './grade.mjs';

function privateDirectory(path){
 const stat=lstatSync(path);
 if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o077))throw Error('evaluation_private_input');
}
function privateJSON(path){
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const stat=fstatSync(fd);
  if(!stat.isFile()||stat.nlink!==1||(stat.mode&0o077))throw Error('evaluation_private_input');
  return JSON.parse(readFileSync(fd,'utf8'));
 }finally{closeSync(fd);}
}
function canonicalDestination(path){
 let parent=path;const tail=[];
 while(!existsSync(parent)){tail.unshift(basename(parent));parent=dirname(parent);}
 return join(realpathSync(parent),...tail);
}
function writePrivate(path,text){
 const temp=path+'.tmp',fd=openSync(temp,'wx',0o600);
 try{fchmodSync(fd,0o600);writeFileSync(fd,text);fsyncSync(fd);}finally{closeSync(fd);}
 renameSync(temp,path);
}
// Intentionally independent of runner/configuration/provider imports. It cannot
// resume analysis or invoke a model: only persisted scoring inputs are read.
export function rescoreRun(runFolder,{outputRoot=runFolder,now=()=>new Date().toISOString(),chartValidator}={}){
 const source=resolve(runFolder),destination=resolve(outputRoot);
 privateDirectory(source);privateDirectory(join(source,'outputs'));
 const saved=privateJSON(join(source,'checkpoint.json'));
 if(!saved.metadata||!Array.isArray(saved.records))throw Error('evaluation_checkpoint_invalid');
 for(const name of ['signature','runtimeHash'])if(typeof saved.metadata[name]!=='string'||!/^[a-f0-9]{64}$/.test(saved.metadata[name]))throw Error('evaluation_checkpoint_invalid');
 if(typeof saved.metadata.agentRevision!=='string'||!/^[a-f0-9]{40}$/.test(saved.metadata.agentRevision))throw Error('evaluation_checkpoint_invalid');
 if(typeof saved.metadata.evaluatorRevision!=='string'||! /^(?:[a-f0-9]{40}|unversioned)$/.test(saved.metadata.evaluatorRevision))throw Error('evaluation_checkpoint_invalid');
 const protectedRoot=realpathSync(join(source,'outputs')),target=canonicalDestination(destination);
 if(target===protectedRoot||target.startsWith(protectedRoot+sep))throw Error('evaluation_output_destination');
 const suite=saved.metadata.suite===undefined?'baseline':saved.metadata.suite;
 const cases=new Map(casesForSuite(suite).map(test=>[test.id,test])),seen=new Set(),records=[];
 for(const original of saved.records){
  const test=cases.get(original.caseId),repeat=original.repeat,key=original.caseId+':'+repeat;
  if(!test||!Number.isInteger(repeat)||repeat<1||repeat>3||seen.has(key)||original.category!==test.category)throw Error('evaluation_checkpoint_invalid');
  seen.add(key);
  if(typeof original.succeeded!=='boolean'||!Number.isFinite(original.elapsedMs)||original.elapsedMs<0)throw Error('evaluation_checkpoint_invalid');
  for(const name of ['modelRounds','scriptRuns','omittedNumbers'])if(original[name]!==null&&(!Number.isSafeInteger(original[name])||original[name]<0))throw Error('evaluation_checkpoint_invalid');
  if(![true,false,null].includes(original.helperUsed)||!(original.responseModel===null||typeof original.responseModel==='string'&&/^[A-Za-z0-9_.:/-]{1,200}$/.test(original.responseModel)))throw Error('evaluation_checkpoint_invalid');
  if(original.helperCallCount!==undefined&&original.helperCallCount!==null&&(!Number.isSafeInteger(original.helperCallCount)||original.helperCallCount<0))throw Error('evaluation_checkpoint_invalid');
  if (original.failedOrRetriedScripts != null && (!Number.isSafeInteger(original.failedOrRetriedScripts)
   || original.failedOrRetriedScripts < 0 || original.failedOrRetriedScripts > 1024)) throw Error('evaluation_checkpoint_invalid');
  if (original.scriptTracePartial !== undefined && typeof original.scriptTracePartial !== 'boolean') throw Error('evaluation_checkpoint_invalid');
  if(!(original.errorCode===null||typeof original.errorCode==='string'&&/^(?:result_agent_[a-z0-9_]{1,80}|evaluation_failed)$/.test(original.errorCode)))throw Error('evaluation_checkpoint_invalid');
  const expected=new RegExp('^outputs/'+test.id+'-'+repeat+'-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\\.json$');
  if(typeof original.outputFile!=='string'||!expected.test(original.outputFile))throw Error('evaluation_output_reference');
  const output=privateJSON(join(source,original.outputFile));
  if(output.caseId!==test.id||output.repeat!==repeat||output.available!==original.succeeded||typeof output.markdown!=='string'||!Array.isArray(output.workbooks))throw Error('evaluation_output_identity');
  const judged=output.available?grade(test,{markdown:output.markdown},output.workbooks,chartValidator):{passed:test.observation?null:false,...(test.observation?{observation:{handling:'analysis_failed'}}:{}),keyNumbersMatch:false,charts:null,excel:null,boundary:false};
  // Preserve measured metrics exactly, and only replace grading fields. Unknown
  // checkpoint properties are not copied into reports (in particular raw text).
  const record=Object.fromEntries(['caseId','category','repeat','succeeded','elapsedMs','responseModel','modelRounds','scriptRuns','omittedNumbers','helperUsed','errorCode','outputFile'].map(name=>[name,original[name]]));
  if(original.helperCallCount!==undefined)record.helperCallCount=original.helperCallCount;
  if(original.failedOrRetriedScripts!==undefined)record.failedOrRetriedScripts=original.failedOrRetriedScripts;
  if(original.scriptTracePartial!==undefined)record.scriptTracePartial=original.scriptTracePartial;
  records.push({...record,previousPassed:typeof original.passed==='boolean'?original.passed:null,...judged});
 }
 const scorerHash=createHash('sha256');
 for(const file of ['grade.mjs','cases.mjs','rescore.mjs','multi-chart-cases.mjs','multi-chart-grade.mjs','case-suites.mjs'])scorerHash.update(file+'\0').update(readFileSync(new URL(file,import.meta.url)));
 const metadata={mode:'rescore_only',...(chartValidator?{hostChartFingerprint:chartValidator.fingerprint}:{}),scoredAt:now(),scorerHash:scorerHash.digest('hex'),sourceSignature:saved.metadata.signature,
  sourceAgentRevision:saved.metadata.agentRevision,sourceEvaluatorRevision:saved.metadata.evaluatorRevision,sourceRuntimeHash:saved.metadata.runtimeHash};
 const report={metadata,records,summary:summarize(records)};
 mkdirSync(target,{recursive:true,mode:0o700});privateDirectory(target);
 const folder=mkdtempSync(join(target,'rescore-'));
 writePrivate(join(folder,'report.json'),JSON.stringify(report,null,2)+'\n');
 writePrivate(join(folder,'summary.md'),summaryMarkdown(report.summary));
 return {folder,...report};
}
