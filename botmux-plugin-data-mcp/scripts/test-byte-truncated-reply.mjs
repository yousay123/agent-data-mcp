import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runNativeResultTask } from '../src/result-agent/native-cli.js';
assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
const root=mkdtempSync(join(tmpdir(),'byte-truncated-reply-'));
try {
 const prefix='文'.repeat(60),url='https://synthetic.invalid/resource?value=synthetic';
 for(const [name,token,partial] of [['number','12345元。','123'],['url',url,'https://synthetic.invalid/res']]) {
  const cli=join(root,'synthetic-cli-'+name),python=join(root,'synthetic-python-'+name);
  const body=prefix+token+'文'.repeat(50001);
  assert(Buffer.byteLength(body)>150000);
  // Narrow only the test subprocess byte budget so this exercises the byte
  // cutoff path independently of the subsequent character-length cutoff.
  // Snapshotting still uses the real Python implementation and inherited FDs.
  writeFileSync(python,`#!${process.env.DATA_MCP_TEST_PYTHON || '/usr/bin/env python3'}
import json,sys
original=json.load
def load(*args,**kwargs):
 p=original(*args,**kwargs)
 if p.get('includeMessage'): p['messageMaxFileBytes']=${Buffer.byteLength(prefix+partial)}
 return p
json.load=load
exec(sys.argv[2])
`,{mode:0o700});
  writeFileSync(cli,`#!${process.execPath}
const fs=require('node:fs');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const p=JSON.parse(line);
 if(p.id!==undefined)console.log(JSON.stringify({id:p.id,result:p.method==='thread/start'?{thread:{id:'synthetic'}}:p.method==='turn/start'?{turn:{id:'synthetic-turn'}}:{}}));
 if(p.method!=='turn/start')return;
 fs.writeFileSync('reply.md',${JSON.stringify(body)});
 console.log(JSON.stringify({method:'turn/completed',params:{turn:{status:'completed'}}}));
});`,{mode:0o700});
  const result=await runNativeResultTask({pluginHome:join(root,name),taskId:randomUUID(),
   config:{endpoint:new URL('http://127.0.0.1:1/model'),model:'synthetic',deadlineMs:Date.now()+5000},
   envelope:{manifest:{columns:['value'],row_count:1},rows:[{value:'synthetic'}]},outputs:['analysis'],question:'Synthetic byte-cut reply.',
   trustedResourceUrls:[url],runtimeConfig:{value:key=>key==='DATA_MCP_RESULT_CLI_BIN'?cli:key==='DATA_MCP_RESULT_CLI_PYTHON'?python:undefined},validateNarrative(){},
  });
  assert.equal(result.markdown,prefix+'\n\n正文过长，已截断。',name+': clean before appending the notice');
  assert(!/[0-9]/u.test(result.markdown));assert(result.markdown.length<50000);
 }
 console.log('byte-cut reply: large Chinese input with mid-number/URL cut cleans the tail before notice and character limiting');
} finally {rmSync(root,{recursive:true,force:true});}
