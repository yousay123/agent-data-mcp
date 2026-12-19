import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { prepareQueryExcelExport } from '../src/mcp/query-excel-export.js';

assert.equal(process.env.BOTMUX_FENCED_RUN, '1', 'fenced_runtime_required');
const script = fileURLToPath(import.meta.url);
const pluginRoot = dirname(dirname(script));
const hash = value => createHash('sha256').update(value).digest('hex');
const delivery = result => result?._meta?.botmuxHostDelivery;
const content = result => JSON.parse(result.content[0].text);
const children = new Set();
const root = fs.realpathSync(fs.mkdtempSync(join(process.env.TMPDIR || '/tmp', 'query-excel-adversarial-')));

function deferred() {
  let resolve;
  const promise = new Promise(complete => { resolve = complete; });
  return { promise, resolve };
}

async function bounded(promise, label, timeout = 5000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

function fixture() {
  const base = join(root, randomUUID());
  fs.mkdirSync(base, { mode: 0o700 });
  const pluginHome = join(base, 'home');
  fs.mkdirSync(pluginHome, { mode: 0o755 });
  const exportRoot = join(base, 'exports');
  fs.mkdirSync(exportRoot, { mode: 0o700 });
  const exportId = `export-${randomUUID().replaceAll('-', '')}`;
  const directory = join(exportRoot, exportId);
  fs.mkdirSync(directory, { mode: 0o700 });
  const bytes = Buffer.from('PK synthetic-private-workbook-canary');
  const path = join(directory, 'synthetic.xlsx');
  fs.writeFileSync(path, bytes, { mode: 0o600 });
  const caller = {
    source: 'gateway_meta', senderType: 'user', requestUserUnionId: 'on_original',
    requestUserOpenId: 'ou_original', requestLarkAppId: 'cli_original', turnId: 'om_original',
    hostCapabilities: ['result_delivery_v1'],
  };
  const args = { sql: 'SELECT synthetic_value', query_plan_id: 'plan-original' };
  const expiresAt = new Date(Date.now() + 120000).toISOString();
  const receipt = {
    schema_version: 1, status: 'complete', truncated: false, export_id: exportId,
    filename: 'synthetic.xlsx', file_bytes: bytes.length, file_sha256: hash(bytes), row_count: 1,
    union_id: caller.requestUserUnionId, lark_app_id: caller.requestLarkAppId,
    session_id: 'session-original', turn_id: caller.turnId, sender_type: 'user',
    requested_sql_sha256: hash(args.sql), file_expires_at: expiresAt,
  };
  const receiptPath = join(directory, 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt), { mode: 0o600 });
  const body = {
    status: 'success', rows: [{ secret: 'MODEL_ROW_CANARY' }],
    file: { path, export_id: exportId, filename: 'synthetic.xlsx', bytes: bytes.length,
      sha256: hash(bytes), row_count: 1, expires_at: expiresAt },
    receipt: { path: receiptPath },
  };
  let runs = 0;
  const input = {
    caller, args, sessionId: 'session-original', pluginHome, exportRoot, protectedDelivery: false,
    execute: async () => { runs++; return body; },
  };
  const ledger = join(pluginHome, 'export-attempts-v1',
    hash(JSON.stringify([caller.requestLarkAppId, caller.requestUserUnionId, input.sessionId, args.query_plan_id])) + '.json');
  return { base, input, body, bytes, ledger, runs: () => runs };
}

function assertFailureCard(result) {
  assert.deepEqual(content(result), { status: 'submitted' });
  assert.equal(delivery(result)?.schemaVersion, 1);
  assert.equal(delivery(result).responseKind, 'final');
  assert.equal(delivery(result).files?.length || 0, 0);
  assert.equal(typeof delivery(result).markdown, 'string');
  assert(delivery(result).markdown.length > 0);
  assert(!JSON.stringify(result.content).includes('MODEL_ROW_CANARY'));
}

function assertNoResend(result) {
  assert.equal(content(result).error_code, 'export_delivery_state_unconfirmed');
  assert.equal(delivery(result), undefined);
}

function startChild(argv, options = {}) {
  const child = spawn(process.execPath, argv, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; });
  child.stderr.on('data', bytes => { stderr += bytes; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      children.delete(child);
      resolve({ code, signal, stdout, stderr });
    });
  });
  done.catch(() => {});
  return { child, done };
}

async function stopChild(peer) {
  if (peer.child.exitCode === null && peer.child.signalCode === null) peer.child.kill('SIGKILL');
  await bounded(peer.done, 'child_cleanup_timeout');
}

async function waitForFile(path) {
  const ready = deferred();
  const timer = setInterval(() => { if (fs.existsSync(path)) ready.resolve(); }, 5);
  try { await bounded(ready.promise, 'child_start_timeout'); }
  finally { clearInterval(timer); }
}

async function withFsOverride(key, replacement, work) {
  const original = fs[key];
  fs[key] = replacement(original);
  syncBuiltinESMExports();
  try { return await work(); }
  finally { fs[key] = original; syncBuiltinESMExports(); }
}

async function childMain(mode) {
  if (mode === 'fifo') {
    const test = fixture();
    const path = process.argv[3] === 'receipt' ? test.body.receipt.path : test.body.file.path;
    fs.unlinkSync(path);
    execFileSync('mkfifo', [path]);
    const result = await prepareQueryExcelExport(test.input);
    assertFailureCard(result);
    process.stdout.write(JSON.stringify({ refused: true }));
    return;
  }
  const descriptor = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  let runs = 0;
  descriptor.input.execute = async () => {
    runs++;
    fs.appendFileSync(descriptor.log, 'execute\n');
    fs.writeFileSync(descriptor.started, 'started');
    await waitForFile(descriptor.release);
    return descriptor.body;
  };
  if (mode === 'race') {
    fs.writeFileSync(process.argv[4], 'ready');
    await waitForFile(descriptor.go);
  }
  const result = await prepareQueryExcelExport(descriptor.input);
  process.stdout.write(JSON.stringify({ runs, result }));
}

async function main() {
  {
    const test = fixture();
    const result = await prepareQueryExcelExport(test.input);
    assert.deepEqual(content(result), { status: 'submitted' });
    assert.equal(delivery(result).files.length, 1);
    assert.deepEqual(fs.readFileSync(delivery(result).files[0].path), test.bytes);
    assert(!JSON.stringify(result.content).includes('MODEL_ROW_CANARY'));
    assert.equal(fs.statSync(join(test.input.pluginHome, 'outbound')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(dirname(test.ledger)).mode & 0o777, 0o700);
  }
  {
    const test = fixture();
    const result = await prepareQueryExcelExport({ ...test.input, exportRoot: undefined });
    assertFailureCard(result);
    assert.equal(test.runs(), 0);
    assert(!fs.existsSync(test.ledger));
  }
  for (const mode of ['fifo']) {
    for (const target of ['workbook', 'receipt']) {
      const peer = startChild([script, mode, target]);
      try {
        const result = await bounded(peer.done, `fifo_${target}_blocked_event_loop`);
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { refused: true });
      } finally { await stopChild(peer); }
    }
  }
  for (const replacement of ['symlink', 'directory', 'permissions']) {
    const test = fixture();
    const gate = deferred();
    test.input.execute = async () => { await gate.promise; return test.body; };
    const pending = prepareQueryExcelExport(test.input);
    const outbound = join(test.input.pluginHome, 'outbound');
    const outside = join(test.base, 'outside');
    fs.mkdirSync(outside, { mode: 0o700 });
    if (replacement === 'permissions') fs.chmodSync(outbound, 0o755);
    else {
      fs.renameSync(outbound, outbound + '.old');
      if (replacement === 'symlink') fs.symlinkSync(outside, outbound);
      else fs.mkdirSync(outbound, { mode: 0o700 });
    }
    gate.resolve();
    const result = await pending;
    assertFailureCard(result);
    assert.deepEqual(fs.readdirSync(outside), []);
    if (replacement !== 'symlink') assert.deepEqual(fs.readdirSync(outbound), []);
  }
  for (const fault of ['write', 'fsync']) {
    const test = fixture();
    let injected = false;
    const key = fault === 'write' ? 'writeFileSync' : 'fsyncSync';
    const result = await withFsOverride(key, original => (...args) => {
      if (!injected && (fault !== 'write' || typeof args[0] === 'number')) {
        injected = true;
        if (fault === 'write') original(args[0], '{');
        throw Object.assign(new Error('synthetic ledger fault'), { code: fault === 'write' ? 'ENOSPC' : 'EIO' });
      }
      return original(...args);
    }, () => prepareQueryExcelExport(test.input));
    assert(injected);
    assert.equal(test.runs(), 0);
    assert(fs.existsSync(test.ledger));
    if (fault === 'write') assert.equal(fs.readFileSync(test.ledger, 'utf8'), '{');
    assertFailureCard(result);
    assertNoResend(await prepareQueryExcelExport(test.input));
    assert.equal(test.runs(), 0);
    const descriptor = join(test.base, 'restart.json');
    fs.writeFileSync(descriptor, JSON.stringify({ input: test.input }));
    const peer = startChild([script, 'restart', descriptor]);
    try {
      const retry = await bounded(peer.done, 'ledger_restart_timeout');
      assert.equal(retry.code, 0, retry.stderr);
      const observed = JSON.parse(retry.stdout);
      assert.equal(observed.runs, 0);
      assertNoResend(observed.result);
    } finally { await stopChild(peer); }
  }
  {
    const test = fixture();
    let fileSyncs = 0;
    const result = await withFsOverride('fsyncSync', original => (...args) => {
      if (fs.fstatSync(args[0]).isFile()) fileSyncs++;
      if (fileSyncs === 2) throw Object.assign(new Error('synthetic staging fault'), { code: 'EIO' });
      return original(...args);
    }, () => prepareQueryExcelExport(test.input));
    assert.equal(fileSyncs, 2);
    assertFailureCard(result);
    assert.deepEqual(fs.readdirSync(join(test.input.pluginHome, 'outbound')), []);
    assertNoResend(await prepareQueryExcelExport(test.input));
    assert.equal(test.runs(), 1);
  }
  {
    const test = fixture();
    const result = await withFsOverride('fsyncSync', original => (...args) => {
      if (fs.fstatSync(args[0]).isDirectory()) throw Object.assign(new Error('synthetic directory fault'), { code: 'EIO' });
      return original(...args);
    }, () => prepareQueryExcelExport(test.input));
    assertFailureCard(result);
    assert.equal(test.runs(), 0);
    assertNoResend(await prepareQueryExcelExport(test.input));
    assert.equal(test.runs(), 0);
  }
  {
    const test = fixture();
    const gate = deferred();
    let runs = 0;
    test.input.execute = async () => { runs++; await gate.promise; return test.body; };
    const pending = prepareQueryExcelExport(test.input);
    assertNoResend(await prepareQueryExcelExport(test.input));
    assert.equal(runs, 1);
    fs.writeFileSync(test.body.file.path, 'tampered');
    gate.resolve();
    assertFailureCard(await pending);
    assertNoResend(await prepareQueryExcelExport(test.input));
    assert.equal(runs, 1);
  }
  {
    const test = fixture();
    const descriptor = {
      input: test.input, body: test.body, log: join(test.base, 'executions'),
      started: join(test.base, 'started'), release: join(test.base, 'release'), go: join(test.base, 'go'),
    };
    const path = join(test.base, 'race.json');
    fs.writeFileSync(path, JSON.stringify(descriptor));
    const peers = [0, 1].map(index => startChild([script, 'race', path, join(test.base, `ready-${index}`)]));
    try {
      await Promise.all([0, 1].map(index => waitForFile(join(test.base, `ready-${index}`))));
      fs.writeFileSync(descriptor.go, 'go');
      await waitForFile(descriptor.started);
      const loser = await bounded(Promise.race(peers.map(peer => peer.done)), 'concurrent_loser_timeout');
      assert.equal(loser.code, 0, loser.stderr);
      assertNoResend(JSON.parse(loser.stdout).result);
      assert.equal(fs.readFileSync(descriptor.log, 'utf8'), 'execute\n');
      fs.writeFileSync(descriptor.release, 'release');
      const outputs = await bounded(Promise.all(peers.map(peer => peer.done)), 'race_completion_timeout');
      for (const output of outputs) assert.equal(output.code, 0, output.stderr);
      const observations = outputs.map(output => JSON.parse(output.stdout));
      assert.equal(observations.reduce((sum, entry) => sum + entry.runs, 0), 1);
      assert.equal(observations.filter(entry => delivery(entry.result)?.files?.length === 1).length, 1);
    } finally { await Promise.all(peers.map(stopChild)); }
  }
  await serverOverlap();
  console.log('query Excel adversarial passed: FIFO workbook/receipt, directory replacement, ledger partial writes/restarts, staging rollback, same-plan overlap and real server routing');
}

async function serverOverlap() {
  const test = fixture();
  const arrived = deferred();
  const release = deferred();
  let calls = 0;
  const service = createServer(async (request, response) => {
    for await (const chunk of request) assert(chunk.length > 0);
    calls++;
    arrived.resolve();
    await release.promise;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(test.body));
  });
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('DATA_MCP_') || key === 'DATA_MCP_ENV_FILE') delete env[key];
  }
  const envFile = join(test.base, 'host.env');
  fs.writeFileSync(envFile, '', { mode: 0o600 });
  const attachments = join(test.base, 'attachments');
  fs.mkdirSync(attachments, { mode: 0o700 });
  Object.assign(env, {
    BOTMUX_PLUGIN_HOME: test.input.pluginHome, BOTMUX_SESSION_ID: test.input.sessionId,
    DATA_MCP_MODEL_MODE: 'single', DATA_MCP_SERVICE_SOCKET_PATH: 'disabled',
    DATA_MCP_SERVICE_BASE_URL: `http://127.0.0.1:${service.address().port}`,
    DATA_MCP_EXPORT_OUTBOX_DIR: test.input.exportRoot, DATA_MCP_EXPORT_AGENT_ATTACHMENTS_DIR: attachments,
    DATA_MCP_ENV_FILE: envFile,
  });
  const peer = startChild([join(pluginRoot, 'src/mcp/server.js')], { env });
  const lines = createInterface({ input: peer.child.stdout });
  const requests = new Map();
  let sequence = 0;
  lines.on('line', line => {
    const value = JSON.parse(line);
    requests.get(value.id)?.resolve(value);
    requests.delete(value.id);
  });
  const rpc = () => {
    const pending = deferred();
    const id = ++sequence;
    requests.set(id, pending);
    const { source, ...caller } = test.input.caller;
    peer.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: {
      name: 'export_query_to_excel_file', arguments: test.input.args,
      _meta: { botmuxTrustedCaller: caller },
    } }) + '\n');
    return pending.promise;
  };
  try {
    const first = rpc();
    await bounded(arrived.promise, 'server_service_not_called');
    const repeated = await bounded(rpc(), 'server_duplicate_timeout');
    assertNoResend(repeated.result);
    assert.equal(calls, 1);
    release.resolve();
    const completed = await bounded(first, 'server_export_timeout');
    assert.equal(delivery(completed.result), undefined);
    const ready = content(completed.result);
    assert.equal(ready.status, 'ready');
    assert.deepEqual(fs.readFileSync(ready.path), test.bytes);
    assert.equal(ready.row_count, 1);
    assert.equal(ready.bytes, test.bytes.length);
    assert.equal(calls, 1);
  } finally {
    release.resolve();
    lines.close();
    await stopChild(peer);
    service.closeAllConnections();
    await new Promise(resolve => service.close(resolve));
  }
}

try {
  if (process.argv[2]) await childMain(process.argv[2]);
  else await main();
} finally {
  for (const child of children) child.kill('SIGKILL');
  fs.rmSync(root, { recursive: true, force: true });
}
