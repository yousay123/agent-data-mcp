import { existsSync, readFileSync, writeFileSync, renameSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { join } from 'node:path';

// Completed attempts only. A process stopped before atomic rename reruns the
// unfinished attempt; no host delivery or database query can be repeated here.
export function openCheckpoint(folder,metadata,cases,repeats=3){
 const path=join(folder,'checkpoint.json');
 let previous=[];
 if(existsSync(path)){
  const saved=JSON.parse(readFileSync(path,'utf8'));
  if(saved.metadata?.signature!==metadata.signature||!Array.isArray(saved.records))throw Error('evaluation_checkpoint_mismatch');
  const ids=new Set(cases.map(c=>c.id)),seen=new Set();
  for(const r of saved.records){
   const key=r.caseId+':'+r.repeat;
   if(!ids.has(r.caseId)||!Number.isInteger(r.repeat)||r.repeat<1||r.repeat>repeats||seen.has(key))throw Error('evaluation_checkpoint_invalid');
   seen.add(key);
  }
  previous=saved.records;metadata=saved.metadata;
 }
 return {metadata,previous,save(records){
  const temp=path+'.tmp';
  writeFileSync(temp,JSON.stringify({metadata,records})+'\n',{mode:0o600});
  const fd=openSync(temp,'r');try{fsyncSync(fd);}finally{closeSync(fd);}
  renameSync(temp,path);
 }};
}
