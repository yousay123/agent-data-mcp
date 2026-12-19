import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const root=mkdtempSync(join(tmpdir(),'metadata-version-'));
const original=zlib.gunzipSync;let decompressions=0;
zlib.gunzipSync=(...args)=>{decompressions++;return original(...args);};syncBuiltinESMExports();
try {
  const {ResultStore}=await import('../src/mcp/result-store.js');
  const store=new ResultStore({pluginHome:root,secret:'X'.repeat(32),config:{idleTtlMs:1000,absoluteTtlMs:10000}});
  const now=Date.now(),identity={appId:'cli_unit',unionId:'on_unit',sessionId:'unit'};
  const payload={padding:'unit'.repeat(20000)};
  const record=store.put(identity,payload,now),revision={version:record.version,generationId:record.generationId};
  const file=store.recordPath(record.bindingKey),before=readFileSync(file,'utf8');
  assert.equal(JSON.parse(before).payloadEncoding,'gzip-json-v1');
  const metadata=store.assertMetadataVersion(identity,revision,now+1);
  assert(!Object.hasOwn(metadata,'payload'));assert.equal(decompressions,0);
  assert.equal(readFileSync(file,'utf8'),before,'read-only authority checks do not rewrite protected payloads');
  assert.throws(()=>store.assertMetadataVersion(identity,{...revision,generationId:'other'},now+1),/version_changed/);
  assert.throws(()=>store.assertMetadataVersion(identity,{...revision,version:record.version+1},now+1),/version_changed/);
  assert.throws(()=>store.assertMetadataVersion({...identity,unionId:'on_other'},revision,now+1),/version_changed/);
  assert.deepEqual(store.assertVersion(identity,revision,now+1).payload,payload,'decoded accessor retains its existing contract');
  assert.equal(decompressions,1);
  assert.throws(()=>store.assertMetadataVersion(identity,revision,now+1001),/version_changed/);
  const replaced=store.put(identity,payload,now+1002);
  assert.equal(replaced.version,record.version);
  assert.notEqual(replaced.generationId,record.generationId);
  assert.throws(()=>store.assertMetadataVersion(identity,revision,now+1003),/version_changed/);
  // A second process publishes a new generation after the authority reader
  // takes an expired snapshot. Checking the old snapshot must not delete it.
  const readRecord=store.readRecord.bind(store);let armed=true;
  store.readRecord=(path,metadataOnly)=>{
    const snapshot=readRecord(path,metadataOnly);
    if(armed&&path===file){
      armed=false;
      const writer=`import {ResultStore} from ${JSON.stringify(new URL('../src/mcp/result-store.js',import.meta.url).href)};
        const s=new ResultStore({pluginHome:${JSON.stringify(root)},secret:'X'.repeat(32),config:{idleTtlMs:1000,absoluteTtlMs:10000}});
        s.put(${JSON.stringify(identity)},{synthetic_value:42},${now+2003});`;
      execFileSync(process.execPath,['--input-type=module','-e',writer],{stdio:'pipe'});
    }
    return snapshot;
  };
  try {assert.throws(()=>store.assertMetadataVersion(identity,{version:replaced.version,generationId:replaced.generationId},now+2003),/version_changed/);}
  finally {store.readRecord=readRecord;}
  assert.equal(store.read(identity,now+2004).record.payload.synthetic_value,42,'an old expiry check preserves the concurrently published generation');
  console.log('metadata-only authority checks: no decompression/rewrite, owner/version/generation/expiry and decoded API compatibility passed');
} finally {zlib.gunzipSync=original;syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
