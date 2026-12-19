import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { ACCESS_AUDIT_MAX_BYTES, accessAuditLimitReceipt, serializeAccessAuditMessage } from '../src/mcp/access-audit-response.js';

if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const root = mkdtempSync(join(tmpdir(), 'synthetic-audit-result-size-'));
const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const nodes = ['node_1_1', 'node_1_2'];
const auditId = i => `access_audit_${String(i).repeat(32)}`;
const caller = { requestUserUnionId: 'on_sample', requestUserOpenId: 'ou_sample',
  requestLarkAppId: 'cli_sample', senderType: 'user', turnId: 'om_sample' };

// Independent synthetic data, using a power-of-two scale and a generated role path.
const rows = Array.from({ length: 2 ** 12 }, (_, index) => ({
  record_type: 'grant', subject_type: 'role', subject_name: 'sample_role',
  access_type: 'SELECT', database: 'sample_db', table: `sample_table_${index}`,
  source_subject_type: 'role', source_subject_name: 'sample_role', resource_kind: 'independent',
  is_partial_revoke: 0, grant_option: 0, has_column_grants: false, active_by_default: true,
  role_path: Array.from({ length: 6 }, (_, j) => `sample_role_${index}_${j}_${'x'.repeat(32)}`),
}));
const audit = { status: 'success', result_class: 'success', verdict: 'consistent',
  scope: 'configured_cluster', execution_identity: 'caller_bound', audit_id: auditId(1),
  cross_node_compared: true, expected_nodes: nodes, observed_nodes: nodes,
  results: rows, node_results: Object.fromEntries(nodes.map(node => [node, rows])),
  differences: [], resource_metadata_anomalies: [] };
function nodeFingerprint(records) {
  const canonical = records.map(row => Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]])));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
// A larger independently generated fixture exercises many column grants.
const denseRows = Array.from({ length: 3 * 2 ** 11 }, (_, index) => ({
  ...rows[index % rows.length], table: `sample_table_${Math.floor(index / 12)}`,
  has_column_grants: index % 4 !== 0,
  ...(index % 4 !== 0 ? { column: `sample_field_${index}` } : {}),
  role_path: Array.from({ length: 6 }, (_, j) => `sample_role_${index}_${j}_${'x'.repeat(32)}`),
}));
const denseLegacy = { ...audit, results: denseRows, node_results: Object.fromEntries(nodes.map(node => [node, denseRows])) };
const denseFingerprint = nodeFingerprint(denseRows);
const twoCopies = { ...denseLegacy, node_results: { [nodes[0]]: denseRows },
  identical_nodes: nodes, node_fingerprints: Object.fromEntries(nodes.map(node => [node, denseFingerprint])) };
const compactAudit = { ...twoCopies, audit_id: auditId(2), results: [], results_omitted: 'see_node_results' };
const holderRows = [{ target_table: 'sample_db.sample_table', subject_type: 'role', subject_name: 'sample_role', permission_class: 'full_table', has_access: true }];
const {resource_metadata_anomalies: ignored, ...holderBase} = audit;
const holderAudit = { ...holderBase, audit_id: auditId(6), results: holderRows, node_results: { [nodes[0]]: [] },
  node_results_omitted: 'see_results', identical_nodes: nodes,
  node_fingerprints: Object.fromEntries(nodes.map(node => [node, nodeFingerprint(holderRows)])) };
const rawFrameAudit = { ...audit, audit_id: auditId(3) };
const overflowRows = rows.concat(rows);
const rawOverflowAudit = { ...audit, audit_id: auditId(4), results: overflowRows,
  node_results: Object.fromEntries(nodes.map(node => [node, overflowRows])) };
const smallRows = rows.slice(0, 2);
const smallAudit = { ...audit, audit_id: auditId(5), results: smallRows,
  node_results: Object.fromEntries(nodes.map(node => [node, smallRows])) };
function divergentAudit(records, id) {
  const different = { ...records[0], table: 'sample_different_table' };
  return { ...audit, audit_id: id, verdict: 'partial', results: [],
    node_results: { [nodes[0]]: records, [nodes[1]]: [different, ...records.slice(1)] },
    differences: [{ item: records[0], present_on: [nodes[0]], missing_on: [nodes[1]] },
      { item: different, present_on: [nodes[1]], missing_on: [nodes[0]] }] };
}
const smallDivergent = divergentAudit(smallRows, auditId(8));
const largeDivergent = divergentAudit(denseRows, auditId(9));
const raw = body => JSON.stringify(body);
const frameBytes = (body, pretty = false) => Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1,
  result: { content: [{ type: 'text', text: JSON.stringify(body, null, pretty ? 2 : 0) }] } }) + '\n');
assert(Buffer.byteLength(raw(rawFrameAudit)) < ACCESS_AUDIT_MAX_BYTES);
assert(frameBytes(rawFrameAudit) > ACCESS_AUDIT_MAX_BYTES, 'fixture must exceed the wire cap but fit the raw HTTP cap');
assert(Buffer.byteLength(raw(rawOverflowAudit)) > ACCESS_AUDIT_MAX_BYTES);
assert(frameBytes(twoCopies) > ACCESS_AUDIT_MAX_BYTES);
assert(frameBytes(compactAudit) < ACCESS_AUDIT_MAX_BYTES);
assert(frameBytes(largeDivergent) > ACCESS_AUDIT_MAX_BYTES);

const payloads = {
  sample_compact: compactAudit, sample_large_frame: rawFrameAudit,
  sample_raw_cap: rawOverflowAudit, sample_small: smallAudit,
  sample_divergent_small: smallDivergent, sample_divergent_large: largeDivergent,
};
const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const request = JSON.parse(Buffer.concat(chunks));
    const body = request.target_tables ? holderAudit : payloads[request.target_roles[0]];
    assert(body);
    const text = raw(body);
    res.writeHead(200, { 'content-type': 'application/json', 'x-data-mcp-audit-id': body.audit_id });
    // A chunked response specifically exercises byte-counted reads, not only
    // rejection based on Content-Length. The client is allowed to cancel it.
    res.write(text); res.end();
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const host = join(root, 'host.env');
writeFileSync(host, `DATA_MCP_SERVICE_BASE_URL=http://127.0.0.1:${server.address().port}\nDATA_MCP_SERVICE_SOCKET_PATH=disabled\n`, { mode: 0o600 });

function start(mode) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('DATA_MCP_')) delete env[key];
  const home = join(root, `home-${mode}`); mkdirSync(home);
  Object.assign(env, { BOTMUX_PLUGIN_HOME: home, BOTMUX_SESSION_ID: `sample_size_${mode}`, DATA_MCP_ENV_FILE: host,
    DATA_MCP_SERVICE_SOCKET_PATH: 'disabled', DATA_MCP_MODEL_MODE: mode });
  if (mode === 'dual') env.DATA_MCP_RESULT_DELIVERY_READ_POLICY = 'receipt-only';
  const child = spawn(process.execPath, [join(pluginRoot, 'dist/mcp/server.js')], { cwd: pluginRoot, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let id = 0;
  const pending = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    try {
      assert(Buffer.byteLength(line) + 1 <= ACCESS_AUDIT_MAX_BYTES, 'oversized MCP frame escaped the guard');
      const message = JSON.parse(line);
      pending.get(message.id)?.resolve(message);
    } catch (error) {
      for (const item of pending.values()) item.reject(error);
    }
  });
  child.stderr.resume();
  const exited = new Promise(resolve => child.once('close', code => {
    for (const item of pending.values()) item.reject(new Error('plugin connection closed'));
    resolve(code);
  }));
  async function rpc(method, params = {}) {
    const seq = ++id;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending.set(seq, { resolve, reject });
        timer = setTimeout(() => reject(new Error('audit result size test timed out')), 15000);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: seq, method, params }) + '\n');
      });
    } finally { clearTimeout(timer); pending.delete(seq); }
  }
  async function call(role, holder = false) {
    const reply = await rpc('tools/call', { name: holder ? 'inspect_ck_subjects_by_table' : 'inspect_ck_resources_by_subject',
      arguments: holder ? { target_tables: ['sample_db.sample_table'] } : { target_roles: [role] }, _meta: { botmuxTrustedCaller: caller } });
    assert(!reply.error, JSON.stringify(reply.error));
    return JSON.parse(reply.result.content[0].text);
  }
  return { call, rpc, async close() { child.stdin.end(); assert.equal(await exited, 0); } };
}

try {
  for (const mode of ['single', 'dual']) {
    const client = start(mode);
    try {
      assert.deepEqual(await client.call('sample_compact'), compactAudit);
      assert.deepEqual(await client.call('sample_role', true), holderAudit);
      assert.deepEqual(await client.call('sample_divergent_small'), smallDivergent);
      for (const [role, id] of [['sample_large_frame', auditId(3)], ['sample_raw_cap', auditId(4)], ['sample_divergent_large', auditId(9)]]) {
        assert.deepEqual(await client.call(role), accessAuditLimitReceipt(id));
        const ping = await client.rpc('ping'); assert.deepEqual(ping.result, {});
        assert.deepEqual(await client.call('sample_small'), smallAudit);
      }
    } finally { await client.close(); }
  }
  // The wire cap measures UTF-8 bytes, even when the string has fewer code units.
  const text = '合'.repeat(Math.floor(ACCESS_AUDIT_MAX_BYTES / 2));
  const multibyte = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } };
  assert(JSON.stringify(multibyte).length < ACCESS_AUDIT_MAX_BYTES);
  assert.deepEqual(JSON.parse(JSON.parse(serializeAccessAuditMessage(multibyte, auditId(7))).result.content[0].text), accessAuditLimitReceipt(auditId(7)));
  console.log(`synthetic ${denseRows.length} records/node (${denseRows.filter(row => row.has_column_grants).length} column grants): original ${frameBytes(denseLegacy, true)} bytes, two copies ${frameBytes(twoCopies)} bytes, one copy ${frameBytes(compactAudit)} bytes`);
  console.log('audit size guards: full/compact, raw and wire overflow, UTF-8, both model modes, and same-connection follow-up passed');
} finally {
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
