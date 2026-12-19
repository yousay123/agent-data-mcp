import { mkdirSync, lstatSync, openSync, writeFileSync, fchmodSync, fsyncSync, closeSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { safeEvaluationTrace } from '../../src/result-agent/evaluation-trace.js';

// Offline scoring input only. No raw text enters checkpoints, stdout or summaries.
export function saveAttemptOutput(folder,test,repeat,output){
 if(!/^[a-z][a-z0-9-]*$/.test(test.id)||!Number.isInteger(repeat)||repeat<1)throw Error('evaluation_output_identity');
 const parent=lstatSync(folder);
 if(!parent.isDirectory()||parent.isSymbolicLink()||(parent.mode&0o077))throw Error('evaluation_private_output');
 const directory=join(folder,'outputs');
 mkdirSync(directory,{mode:0o700,recursive:true});
 const stat=lstatSync(directory);
 if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o077))throw Error('evaluation_private_output');
 const filename=test.id+'-'+repeat+'-'+randomUUID()+'.json';
 const path=join(directory,filename),temp=path+'.tmp';
 let fd;
 try{
  fd=openSync(temp,'wx',0o600);fchmodSync(fd,0o600);
  writeFileSync(fd,JSON.stringify({caseId:test.id,repeat,available:output.available??true,markdown:String(output.markdown??''),workbooks:output.workbooks||[],...(Object.hasOwn(output,'trace') ? { trace:safeEvaluationTrace(output.trace) } : {})})+'\n');
  fsyncSync(fd);closeSync(fd);fd=undefined;
  // Unique immutable names retain an orphaned output if interruption preceded checkpointing.
  renameSync(temp,path);
  return 'outputs/'+filename;
 }finally{if(fd!==undefined)closeSync(fd);try{unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}}
}
