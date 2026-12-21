// Real MCP stdio + authenticated HTTP service + independently synthetic SQL data.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { installFakeBotmux } from './test-botmux-fixture.mjs';

if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const plugin = fileURLToPath(new URL('../', import.meta.url));
const repository = fileURLToPath(new URL('../../', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'synthetic-permission-mapping-'));
const python = process.env.DATA_MCP_TEST_PYTHON || 'python3';
const children = [];
const caller = { requestUserOpenId:'ou_sample_actor', requestUserUnionId:'on_sample_actor',
  requestLarkAppId:'cli_sample', senderType:'user', turnId:'om_sample', hostCapabilities:['result_delivery_receipt_only_v1'] };
const lookup = "SELECT lookup_key, mapped_label FROM sample_directory.sample_links WHERE lookup_key IN ('sample_key_0','sample_key_1')";
const fake = installFakeBotmux(root);
const cleanEnv = () => {
  const env = fake.env();
  for (const key of Object.keys(env)) if (key.startsWith('DATA_MCP_')) delete env[key];
  return env;
};
function track(child) {
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const ended = new Promise(resolve => child.once('close', (code, signal) => resolve({code, signal, stderr})));
  children.push({child, ended});
  return {child, ended, stderr: () => stderr};
}
function start(mode, host) {
  const env = {...cleanEnv(), BOTMUX_SESSION_ID:`sample_${mode}`, BOTMUX_PLUGIN_HOME:join(root,`plugin_${mode}`),
    DATA_MCP_ENV_FILE:host, DATA_MCP_MODEL_MODE:mode, DATA_MCP_SERVICE_SOCKET_PATH:'disabled'};
  if (mode === 'dual') env.DATA_MCP_RESULT_DELIVERY_READ_POLICY = 'receipt-only';
  const worker = track(spawn(process.execPath,[join(plugin,'dist/mcp/server.js')],{cwd:plugin,env,stdio:['pipe','pipe','pipe']}));
  let sequence = 0;
  const pending = new Map();
  createInterface({input:worker.child.stdout}).on('line',line => {
    const value = JSON.parse(line);
    pending.get(value.id)?.(value);
    pending.delete(value.id);
  });
  return {
    async rpc(method, params={}) {
      const id = ++sequence;
      return new Promise((resolve,reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('mapping_mcp_timeout')); },10000);
        pending.set(id,value => { clearTimeout(timer); resolve(value); });
        worker.child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
      });
    },
    async call(name, args, identity=caller) {
      return this.rpc('tools/call',{name,arguments:args,_meta:{botmuxTrustedCaller:identity}});
    },
    async close() {
      worker.child.stdin.end();
      const exit = await worker.ended;
      assert.equal(exit.code,0);
      assert(!exit.stderr.includes('SYNTHETIC_UNAPPROVED'));
    },
  };
}
const payload = response => JSON.parse(response.result.content[0].text);
async function validate(client, sql) {
  const result = payload(await client.call('validate_sql_for_user',{sql,datasource:'tchouse-c'}));
  assert.equal(result.status,'success');
  assert.match(result.query_plan_id,/^qplan_[A-Za-z0-9_-]{32}$/);
  return result.query_plan_id;
}
try {
  const service = track(spawn(python,['-m','tests.fixtures.permission_mapping_service',root],{
    cwd:repository,env:{...cleanEnv(),PYTHONPATH:join(repository,'src')},stdio:['ignore','ignore','pipe']}));
  const portFile = join(root,'api-port');
  let base;
  for (let attempt=0; attempt<150; attempt++) {
    if (existsSync(portFile)) {
      base = `http://127.0.0.1:${readFileSync(portFile,'utf8')}`;
      try { if ((await fetch(`${base}/health`,{signal:AbortSignal.timeout(1000)})).ok) break; } catch { /* Server starting. */ }
    }
    if (service.child.exitCode !== null) throw new Error('mapping_fixture_exited');
    base = undefined;
    await delay(50);
  }
  assert(base,'synthetic mapping service must be ready');
  const host = join(root,'host.env');
  writeFileSync(host,`DATA_MCP_RESULT_BINDING_HMAC_KEY=synthetic_mapping_binding_0123456789abcdef\nDATA_MCP_SERVICE_BASE_URL=${base}\nDATA_MCP_SERVICE_SOCKET_PATH=disabled\nDATA_MCP_INTERNAL_AUTH_TOKEN=synthetic_mapping_test_token\n`,{mode:0o600});
  const dual = start('dual',host);
  assert((await dual.rpc('tools/list')).result.tools.some(tool => tool.name === 'run_ck_permission_metadata_for_user'));
  const plan = await validate(dual,lookup);
  const result = payload(await dual.call('run_ck_permission_metadata_for_user',{sql:lookup,query_plan_id:plan,request_user_union_id:'on_spoofed'}));
  assert.equal(result.status,'success');
  assert.equal(result.permission_metadata_kind,'configured_mapping');
  assert.equal(result.permission_metadata_table,'sample_directory.sample_links');
  assert.deepEqual(result.rows,[{lookup_key:'sample_key_0',mapped_label:'sample_label_0_2'}]);
  assert.deepEqual(result.columns.map(column=>column.name),['lookup_key','mapped_label']);
  assert(!Object.hasOwn(result,'sql_account_binding'));
  assert(!Object.hasOwn(result,'sql'));
  for (const sql of [
    "SELECT extra_value FROM sample_directory.sample_links WHERE lookup_key IN ('sample_key_0')",
    "SELECT mapped_label FROM sample_directory.sample_links WHERE lookup_key LIKE 'sample%'",
    "SELECT mapped_label FROM sample_directory.sample_links WHERE lookup_key IN ('sample_key_0','sample_key_1','sample_key_2')",
  ]) {
    const rejected = payload(await dual.call('run_ck_permission_metadata_for_user',{sql,query_plan_id:await validate(dual,sql)}));
    assert.equal(rejected.error_code,'isolated_delivery_required');
    assert(!Object.hasOwn(rejected,'rows'));
  }
  const config = join(root,'mapping.json');
  const nextPlan = await validate(dual,lookup);
  chmodSync(config,0o644);
  const disabled = payload(await dual.call('run_ck_permission_metadata_for_user',{sql:lookup,query_plan_id:nextPlan}));
  assert.equal(disabled.error_code,'isolated_delivery_required');
  chmodSync(config,0o600);
  const untrusted = payload(await dual.call('run_ck_permission_metadata_for_user',{sql:lookup,query_plan_id:nextPlan},{...caller,senderType:'bot'}));
  assert.equal(untrusted.error_code,'trusted_human_or_schedule_required');
  assert.equal(payload(await dual.call('run_ck_permission_metadata_for_user',{sql:lookup,query_plan_id:nextPlan})).status,'success');
  await dual.close();
  const single = start('single',host);
  assert(!(await single.rpc('tools/list')).result.tools.some(tool => tool.name === 'run_ck_permission_metadata_for_user'));
  const singleResult = payload(await single.call('run_query_for_user',{sql:lookup,query_plan_id:await validate(single,lookup),datasource:'tchouse-c'}));
  assert.equal(singleResult.rows.length,3);
  assert(!Object.hasOwn(singleResult,'permission_metadata_kind'));
  await single.close();
  const audit = service.stderr().split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  }).filter(event=>event.event_type==='query_plan_execution'&&event.detail.permission_metadata_kind==='configured_mapping');
  assert.equal(audit.length,2);
  assert(audit.every(event=>event.union_id==='on_sample_actor'&&event.detail.permission_metadata_key_count===2));
  assert(!JSON.stringify(audit).includes('sample_key_0'));
  console.log('configured permission mapping: actual service + protected MCP, latest partition, strict scope, config revocation, caller binding, audit and unchanged single mode passed');
} finally {
  for (const {child,ended} of children.reverse()) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await ended;
  }
  rmSync(root,{recursive:true,force:true});
}
