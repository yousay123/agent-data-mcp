import {spawn} from 'node:child_process';
import {join} from 'node:path';
const program=String.raw`
import fcntl, os, sys
try:
    path=sys.argv[1]
    try: fd=os.open(path,os.O_RDWR|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    except FileExistsError: fd=os.open(path,os.O_RDWR|os.O_NOFOLLOW)
    try: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError: print('busy',flush=True);sys.exit(0)
    print('ready',flush=True)
    sys.stdin.read()
except Exception:
    print('fault',flush=True)
`;
// Evaluation isolation, not the soft production model cap. Never delete or
// rewrite this inode: an alive (even SIGSTOP-ed) runner keeps its OS lock.
export function acquireRunLock(folder,python,onLost=()=>process.kill(process.pid,'SIGTERM')){
 return new Promise((resolve,reject)=>{
  const child=spawn(python,['-E','-s','-B','-c',program,join(folder,'runner.lock')],{stdio:['pipe','pipe','ignore']});
  let granted=false,released=false,settled=false,text='';
  const release=()=>{released=true;child.stdin.end();};
  const no=code=>{if(settled)return;settled=true;clearTimeout(timer);release();reject(Error(code));};
  const timer=setTimeout(()=>no('evaluation_lock_failed'),5000);
  child.stdin.on('error',()=>no('evaluation_lock_failed'));child.on('error',()=>no('evaluation_lock_failed'));
  child.stdout.on('data',chunk=>{
   if(settled)return;text+=chunk;if(text.length>64)return no('evaluation_lock_failed');
   if(!text.includes('\n'))return;
   if(text.trim()!=='ready')return no(text.trim()==='busy'?'evaluation_already_running':'evaluation_lock_failed');
   settled=true;granted=true;clearTimeout(timer);resolve({release});
  });
  child.on('close',()=>{if(granted&&!released)onLost();else no('evaluation_lock_failed');});
 });
}
