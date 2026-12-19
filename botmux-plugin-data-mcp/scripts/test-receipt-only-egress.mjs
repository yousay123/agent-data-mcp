import assert from 'node:assert/strict';
import { receiptOnlyEnabled, receiptOnlyPayload, receiptOnlyToolResult } from '../src/mcp/receipt-only-egress.js';
import { userFailureMarkdown } from '../src/mcp/user-failure-delivery.js';

for (const [failure, category] of [
  [{error_code:'ck_47',quality_warnings:['Unknown identifier PRIVATE_FIELD in db.orders']},'sql_error'],
  [{error_code:'unknown_column',issues:[{message:'Unknown column private_column'}]},'sql_error'],
  [{error_code:'permission_denied',issues:[{message:'SELECT denied on private_db.orders'}]},'permission_denied'],
  [{error_code:'query_timeout'},'timeout'],
  [{error_name:'MEMORY_LIMIT_EXCEEDED'},'result_limit'],
  [{error_code:'result_agent_failed'},'processing_failed'],
  [{error_code:'result_agent_external_tool_outcome_unknown'},'delivery_uncertain'],
]) {
  const markdown=userFailureMarkdown(failure);
  assert(markdown.includes(category));
  for(const text of failure.quality_warnings||[])assert(markdown.includes(text));
  for(const issue of failure.issues||[])assert(markdown.includes(issue.message));
  assert.deepEqual(receiptOnlyPayload('deliver_query_result_for_user',failure),{status:'submitted'});
}
const secretCard=userFailureMarkdown({message:'password=private-password Bearer private-token'});
assert(!secretCard.includes('private-password'));assert(!secretCard.includes('private-token'));

const capable = { hostCapabilities: ['result_delivery_receipt_only_v1'] };
for (const mode of ['single', 'dual']) {
  for (const policy of ['', 'legacy', 'receipt-only']) {
    for (const caller of [{}, capable]) {
      assert.equal(receiptOnlyEnabled(mode, caller, policy), mode === 'dual'
        && (policy === 'receipt-only' || (!policy && caller === capable)));
    }
  }
}
const deliveryId = 'data-result-12345678-1234-1234-1234-123456789abc';
const payload = body => ({ content: [{ type: 'text', text: JSON.stringify(body) }] });
const publicBody = (name, body) => JSON.parse(receiptOnlyToolResult(name, payload(body)).content[0].text);
// Independently synthetic diagnostic fixtures, not live validation records.
const validationIssue = {code:'sql_error',severity:'error',ck_error_name:'NO_COMMON_TYPE',
  ck_error_code:386,http_status:500,elapsed_ms:125,retryable:false,
  probe_query_id:`metadata_probe_query_${'ef'.repeat(16)}`,failure_stage:'query_access_probe',
  message:'SYNTHETIC_PRIVATE_DRIVER',suggested_action:'SYNTHETIC_PRIVATE_DRIVER'};
const validationReceipt=publicBody('validate_sql_for_user',{status:'validation_error',issues:[validationIssue]});
const {masked_message:validationMessage,...validationFields}=validationReceipt;
assert.deepEqual(validationFields,{status:'validation_error',issue_codes:['sql_error'],ck_error_code:386,ck_error_name:'NO_COMMON_TYPE',retryable:false});
assert.equal(typeof validationMessage,'string');assert(validationMessage.length>0);
assert(!JSON.stringify(validationReceipt).includes('SYNTHETIC_PRIVATE_DRIVER'));
const mixedValidation=publicBody('validate_sql_for_user',{status:'validation_error',issues:[
  {code:'unknown_table',message:'SYNTHETIC_PRIVATE_SCHEMA'},validationIssue,
]});
assert.deepEqual(mixedValidation,{status:'validation_error'},'unsupported issue classes must fail closed');
const multiple=publicBody('validate_sql_for_user',{status:'validation_error',issues:[
  validationIssue,{code:'permission_denied',retryable:false},
]});
assert.deepEqual(multiple.issue_codes,['permission_denied','sql_error']);
assert.equal(typeof multiple.masked_message,'string');assert(multiple.masked_message.length>0);
const truncatedValidation=publicBody('validate_sql_for_user',{status:'validation_error',
  omitted_issue_count:5,issues:Array.from({length:20},()=>validationIssue)});
assert.deepEqual(truncatedValidation,{status:'validation_error'},'unknown omitted reasons must not be relabelled');
const resultTools = ['deliver_query_result_for_user', 'continue_query_result_for_user',
  'get_query_delivery_status_for_user', 'inspect_registered_resources_for_user',
  'run_query_for_user'];
for (const name of resultTools) {
  for (const status of ['success', 'error', 'validation_error', 'not_found', 'failed', 'timeout', 'empty', 'sql_error', 'host_status_required']) {
    assert.equal(JSON.stringify(receiptOnlyToolResult(name, payload({ status, deliveryId,
      messageId: 'om_safe', rows: ['PRIVATE_ROW'], row_count: status === 'empty' ? 0 : 42,
      error_code: 'PRIVATE_DB_ERROR' }))), JSON.stringify(payload({ status: 'submitted' })));
  }
}
for (const name of ['inspect_ck_resources_by_subject', 'inspect_ck_subjects_by_table',
  'audit_ck_default_role_baseline']) {
  for (const row_count of [0, 1, 987654321]) {
    const body = { status: 'host_status_required', deliveryId, pluginId: 'data-mcp',
      row_count, rows: [{ secret: 'PRIVATE_ROW' }], columns: ['PRIVATE_ALIAS'],
      truncated: row_count > 1, empty: row_count === 0, elapsed_ms: row_count,
      observedAt: 'PRIVATE_TIME', latestAttempt: { error_code: 'PRIVATE_ERROR' },
      analysis: { status: row_count ? 'completed' : 'degraded', chunk_count: row_count,
        compression: { before_bytes: row_count }, completeness_failure: { actual_rows: row_count } },
      message: 'PRIVATE_DB_ERROR', resources: [{ provider_record_count: row_count }] };
    assert.deepEqual(publicBody(name, body), { status: 'host_status_required', deliveryId, pluginId: 'data-mcp' });
  }
  for (const status of ['result_agent_result_incomplete', 'empty', 'sql_error', 'expired', 'PRIVATE_ERROR']) {
    assert.deepEqual(publicBody(name, { status, error_code: status, message: 'PRIVATE_DB_ERROR' }), { status: 'unknown' });
  }
}
// All snapshot metadata below is independently constructed, not copied from a
// real refresh: three synthetic catalog entries and a fixed future timestamp.
const snapshot = { status: 'success', version: '20990102T030405Z-0123abcd',
  partition: '20990101', row_count: Array.from({ length: 3 }).length,
  catalog_sha256: 'ab'.repeat(32), source_table: 'synthetic.dictionary' };
const snapshotCaller = { callerSource: 'schedule_creator', senderType: 'user',
  taskId: 'synthetic_refresh', turnId: 'schedule:synthetic_refresh:synthetic',
  capturedAt: '2099-01-02T03:04:05.000Z', requestUserUnionId: 'on_do_not_echo' };
const snapshotPublic = body => JSON.parse(receiptOnlyToolResult('refresh_metadata_snapshot',
  payload(body), snapshotCaller).content[0].text);
const audit = { caller_source: 'schedule_creator', sender_type: 'user',
  task_id: snapshotCaller.taskId, turn_id: snapshotCaller.turnId, captured_at: snapshotCaller.capturedAt };
assert.deepEqual(snapshotPublic({ ...snapshot, rows: ['PRIVATE_ROW'], message: 'PRIVATE_ERROR',
  audit_context: { task_id: 'PRIVATE_UPSTREAM_ECHO' } }), { ...snapshot, audit_context: audit });
for (const status of ['error', 'validation_error', 'not_found', 'failed']) {
  assert.deepEqual(snapshotPublic({ status, error_code: 'metadata_snapshot_service_unreachable',
    message: 'PRIVATE_ERROR', rows: ['PRIVATE_ROW'] }),
  { status, error_code: 'metadata_snapshot_service_unreachable', audit_context: audit });
}
assert.deepEqual(snapshotPublic({ status: 'validation_error', issues: [
  { code: 'metadata_snapshot_schedule_identity_required', message: 'PRIVATE_ERROR' }],
}), { status: 'validation_error', error_code: 'metadata_snapshot_schedule_identity_required', audit_context: audit });
assert.deepEqual(snapshotPublic({ status: 'error', error_code: 'PRIVATE_ERROR' }),
  { status: 'error', error_code: 'metadata_snapshot_refresh_error', audit_context: audit });
for (const [key, value] of [['version', 'PRIVATE_ERROR'], ['partition', 'PRIVATE_ERROR'],
  ['row_count', '3'], ['row_count', -1], ['row_count', Number.MAX_SAFE_INTEGER + 1],
  ['catalog_sha256', 'PRIVATE_ERROR']]) {
  assert.deepEqual(snapshotPublic({ ...snapshot, [key]: value }),
    { status: 'unknown', error_code: 'metadata_snapshot_receipt_invalid', audit_context: audit });
}
const invalidTable = snapshotPublic({ ...snapshot, source_table: 'PRIVATE_ERROR; SELECT secret' });
assert(!Object.hasOwn(invalidTable, 'source_table'));
assert.deepEqual(snapshotPublic({ status: 'unknown', error_code: 'PRIVATE_ERROR' }),
  { status: 'unknown', audit_context: audit });
assert.deepEqual(receiptOnlyPayload('get_query_delivery_status_for_user', {
  status: 'delivered', deliveryId, messageId: 'om_safe', attachmentMessageIds: ['om_file'],
  attachmentCount: 1, analysis: { chunk_count: 42 }, observedAt: 'PRIVATE_TIME',
}), { status: 'submitted' });
for (const status of ['success', 'validation_error']) {
  const body = { status, query_plan_id: 'qplan_synthetic', normalized_sql: 'PRIVATE_DYNAMIC_SQL',
    columns: ['PRIVATE_ALIAS'], tables: ['PRIVATE_TABLE'], sample_rows: [{ value: 'PRIVATE_ROW' }],
    dry_run: { rows: ['PRIVATE_ROW'] }, issues: [{ code: 'PRIVATE_ERROR', message: 'PRIVATE_DB_ERROR' }] };
  assert.deepEqual(publicBody('validate_sql_for_user', body), status === 'success'
    ? { status: 'success', query_plan_id: 'qplan_synthetic' } : { status: 'validation_error' });
}
assert.deepEqual(publicBody('search_dlc_tables_for_user', { status: 'error', message: 'PRIVATE_DB_ERROR' }), { status: 'error', error_code: 'request_failed', message: 'Data request failed' });
assert.deepEqual(publicBody('search_dlc_tables_for_user', { status: 'success', row_count: 42,
  rows: ['PRIVATE_ROW'], candidates: [{ full_name: 'trusted.table', description: 'catalog',
    partition_fields: ['ds'], authoritative: true, sample_rows: ['PRIVATE_ROW'],
    columns: [{ name: 'amount', type: 'Decimal', description: 'catalog', sample: 'PRIVATE_ROW' }] }],
  requires_confirmation: false }), { status: 'success', datasource: 'dlc', requires_confirmation: false,
  candidates: [{ full_name: 'trusted.table', description: 'catalog', partition_fields: ['ds'], authoritative: true,
    columns: [{ name: 'amount', type: 'Decimal', description: 'catalog' }] }] });
// The same generic failure projection applies regardless of the lookup tool.
for (const name of ['search_dlc_tables_for_user', 'inspect_ck_subjects_by_table', 'inspect_ck_resources_by_subject', 'synthetic_metadata_tool']) {
  for (const status of ['error', 'validation_error', 'failed', 'not_found']) {
    const upstream = {status,error_code:'unsupported_datasource',message:'SYNTHETIC_PRIVATE_DETAIL',
      sql:'SELECT private_synthetic_value',rows:[{private:23*19}],detail:{token:'SYNTHETIC_PRIVATE_TOKEN'},
      deliveryId,messageId:'om_private',issue_codes:['SYNTHETIC_PRIVATE_CODE']};
    assert.deepEqual(publicBody(name,upstream),{status:'error',error_code:'unsupported_datasource',message:'Data source is not enabled'});
    assert.deepEqual(publicBody(name,{...upstream,error_code:'permission_denied'}),
      {status:'error',error_code:'permission_denied',message:'Query permission denied'});
    for (const code of ['__proto__','toString','SYNTHETIC_PRIVATE_CODE','has space','bad-code','1code','a'.repeat(65),'error\n',23*19,null,{}]) {
      assert.deepEqual(publicBody(name,{...upstream,error_code:code}),
        {status:'error',error_code:'request_failed',message:'Data request failed'});
    }
  }
}
for (const code of ['export_input_invalid','export_delivery_file_too_large','export_receipt_mismatch','synthetic_future_error','constructor','a'+'1'.repeat(63)]) {
  assert.deepEqual(publicBody('export_query_to_excel_file',{status:'error',error_code:code,message:'SYNTHETIC_PRIVATE_DETAIL'}),
    {status:'error',error_code:code,message:'Data request failed'});
}
for (const code of ['data_mcp_service_unreachable','metadata_snapshot_service_unreachable','access_audit_service_unreachable']) {
  assert.deepEqual(publicBody('synthetic_metadata_tool',{status:'error',error_code:code,message:'SYNTHETIC_PRIVATE_DETAIL'}),
    {status:'error',error_code:code,message:'Data service connection failed'});
}
assert.deepEqual(publicBody('synthetic_metadata_tool',{status:'validation_error',issues:[{code:'sql_error',message:'SYNTHETIC_PRIVATE_DETAIL'}]}),
  {status:'error',error_code:'sql_error',message:'SQL expression is invalid'});
// Do not expand the established validation wire enum when adding a generic
// tool error: older host validation consumers must continue to fail closed.
assert.deepEqual(publicBody('validate_sql_for_user',{status:'validation_error',issues:[{code:'unsupported_datasource'}]}),{status:'validation_error'});

const metadata = payload({ status: 'success', results: [{ table_name: 'trusted_catalog_table' }] });
assert.strictEqual(receiptOnlyToolResult('search_metadata_snapshot', metadata), metadata);
const envelope = { ...payload({ status: 'submitted', deliveryId, rows: ['PRIVATE_ROW'] }),
  _meta: { botmuxHostDelivery: { markdown: 'PRIVATE_HOST_CUSTODY_CONTENT', readPolicy: 'receipt-only' } } };
const blockedAdmission = { status: 'error', error_code: 'protected_result_host_required',
  sql: 'SYNTHETIC_PRIVATE_SQL', detail: 'SYNTHETIC_PRIVATE_DETAIL' };
const { message: admissionHint, ...failureReceipt } = publicBody('deliver_query_result_for_user', blockedAdmission);
assert.deepEqual(failureReceipt, { status: 'failed', error_code: 'protected_result_host_required' });
assert.equal(typeof admissionHint, 'string');
assert(!admissionHint.includes(blockedAdmission.detail));
assert.deepEqual(publicBody('get_query_delivery_status_for_user', blockedAdmission),
  { ...failureReceipt, message: admissionHint });
assert.deepEqual(publicBody('deliver_query_result_for_user', { ...blockedAdmission, status: 'success' }),
  { status: 'submitted' });
const failureHandoff = receiptOnlyToolResult('deliver_query_result_for_user', {
  ...payload(blockedAdmission), _meta: envelope._meta,
});
assert.deepEqual(JSON.parse(failureHandoff.content[0].text), { status: 'submitted' });
assert.strictEqual(failureHandoff._meta.botmuxHostDelivery, envelope._meta.botmuxHostDelivery);
const filtered = receiptOnlyToolResult('deliver_query_result_for_user', envelope);
assert.strictEqual(filtered._meta.botmuxHostDelivery, envelope._meta.botmuxHostDelivery);
assert.deepEqual(JSON.parse(filtered.content[0].text), { status: 'submitted' });
console.log('receipt-only egress behavior tests passed');

// Independently constructed two-node permission metadata, without host names or credentials.
const clusterNodes = ['node_1_1', 'node_1_2'];
const clusterGrant = { record_type: 'grant', subject_type: 'role', subject_name: 'sample_role',
  database: 'demo', table: 'sample_events', resource_kind: 'orphan' };
const presence = { database: 'demo', table: 'sample_events', kind: 'orphan_grant', present_on: [], missing_on: clusterNodes };
const clusterAudit = {
  status: 'success', result_class: 'success', verdict: 'partial', scope: 'configured_cluster',
  execution_identity: 'caller_bound', audit_id: `access_audit_${'a'.repeat(32)}`,
  cross_node_compared: true, expected_nodes: clusterNodes, observed_nodes: clusterNodes,
  results: [clusterGrant], node_results: Object.fromEntries(clusterNodes.map(node => [node, [clusterGrant]])),
  differences: [], resource_metadata_anomalies: [presence],
};
const resourceAudit = body => publicBody('inspect_ck_resources_by_subject', body);
assert.deepEqual(resourceAudit(clusterAudit), clusterAudit);
const partialPresence = { ...presence, kind: 'partial_presence', present_on: [clusterNodes[0]], missing_on: [clusterNodes[1]] };
const partialAudit = { ...clusterAudit, resource_metadata_anomalies: [partialPresence] };
assert.deepEqual(resourceAudit(partialAudit), partialAudit);
for (const invalid of [
  { ...clusterAudit, observed_nodes: [clusterNodes[0]] },
  { ...clusterAudit, cross_node_compared: false },
  { ...clusterAudit, expected_nodes: [clusterNodes[0], 'private-host'], observed_nodes: [clusterNodes[0], 'private-host'] },
  { ...clusterAudit, node_results: { ...clusterAudit.node_results, 'private-host': [] } },
  { ...clusterAudit, resource_metadata_anomalies: [{ ...presence, missing_on: [clusterNodes[0], clusterNodes[0]] }] },
  { ...clusterAudit, resource_metadata_anomalies: [{ ...partialPresence, kind: 'orphan_grant' }] },
  { ...clusterAudit, resource_metadata_anomalies: [{ ...presence, endpoint: 'PRIVATE_ENDPOINT' }] },
  { ...clusterAudit, resource_metadata_anomalies: undefined },
  { ...clusterAudit, verdict: 'consistent' },
  { ...clusterAudit, scope: 'single_endpoint' },
  { ...clusterAudit, execution_identity: 'unbound' },
]) {
  assert.deepEqual(resourceAudit(invalid), { status: 'error', error_code: 'access_audit_receipt_invalid', message: 'Data request failed' });
}
const failedClusterAudit = {
  status: 'error', result_class: 'inconclusive', verdict: 'inconclusive', scope: 'configured_cluster',
  execution_identity: 'caller_bound', audit_id: clusterAudit.audit_id, cross_node_compared: false,
  expected_nodes: clusterNodes, observed_nodes: [clusterNodes[0]], results: [], node_results: {}, differences: [],
  error_code: 'access_audit_incomplete', node_errors: [{ node: clusterNodes[1], reason: 'cluster_node_mismatch' }],
};
assert.deepEqual(resourceAudit(failedClusterAudit), failedClusterAudit);
const invalidFailedAudit = resourceAudit({ ...failedClusterAudit, node_errors: [{ node: 'private-host', reason: 'cluster_node_mismatch' }] });
assert.equal(invalidFailedAudit.status, 'error');
assert(!Object.hasOwn(invalidFailedAudit, 'node_errors'));
assert(!JSON.stringify(invalidFailedAudit).includes('private-host'));

// Compacted node records must cover the full expected cluster and match their
// ordered content fingerprints. Keep legacy full-node payloads compatible.
const { createHash } = await import('node:crypto');
const orderedRecord = Object.fromEntries(Object.keys(clusterGrant).sort().map(key => [key, clusterGrant[key]]));
const fingerprint = createHash('sha256').update(JSON.stringify([orderedRecord])).digest('hex');
const compactAudit = { ...clusterAudit, results: [], results_omitted: 'see_node_results', node_results: { [clusterNodes[0]]: [clusterGrant] },
  identical_nodes: clusterNodes, node_fingerprints: Object.fromEntries(clusterNodes.map(node => [node, fingerprint])) };
assert.deepEqual(resourceAudit(compactAudit), compactAudit);
for (const invalid of [
  { ...compactAudit, identical_nodes: [clusterNodes[0]] },
  { ...compactAudit, identical_nodes: [clusterNodes[0], clusterNodes[0]] },
  { ...compactAudit, identical_nodes: [clusterNodes[0], 'private-host'] },
  { ...compactAudit, node_fingerprints: { [clusterNodes[0]]: fingerprint } },
  { ...compactAudit, node_fingerprints: { [clusterNodes[0]]: fingerprint, [clusterNodes[1]]: 'a'.repeat(64) } },
  { ...compactAudit, node_fingerprints: Object.fromEntries(clusterNodes.map(node => [node, 'a'.repeat(64)])) },
  { ...compactAudit, node_fingerprints: { ...compactAudit.node_fingerprints, 'private-host': fingerprint } },
  { ...compactAudit, node_results: { [clusterNodes[0]]: [clusterGrant], [clusterNodes[1]]: [clusterGrant] } },
  { ...compactAudit, results: [clusterGrant] },
  { ...compactAudit, results_omitted: undefined },
  { ...compactAudit, results_omitted: 'see_results' },
  { ...compactAudit, node_results_omitted: 'see_results' },
  { ...compactAudit, differences: [{ item: clusterGrant, present_on: [clusterNodes[0]], missing_on: [clusterNodes[1]] }] },
  { ...compactAudit, scope: 'single_endpoint' },
]) {
  assert.deepEqual(resourceAudit(invalid), { status: 'error', error_code: 'access_audit_receipt_invalid', message: 'Data request failed' });
}
const holderRecord = { target_table: 'sample_db.sample_table', subject_type: 'role', subject_name: 'sample_role', permission_class: 'full_table', has_access: true };
const orderedHolder = Object.fromEntries(Object.keys(holderRecord).sort().map(key => [key, holderRecord[key]]));
const holderFingerprint = createHash('sha256').update(JSON.stringify([orderedHolder])).digest('hex');
const holders = { ...compactAudit, results: [holderRecord], node_results: { [clusterNodes[0]]: [] },
  results_omitted: undefined, node_results_omitted: 'see_results', resource_metadata_anomalies: undefined,
  verdict: 'consistent', node_fingerprints: Object.fromEntries(clusterNodes.map(node => [node, holderFingerprint])) };
const holderPublic = body => publicBody('inspect_ck_subjects_by_table', body);
assert.deepEqual(holderPublic(holders), JSON.parse(JSON.stringify(holders)));
for (const invalid of [
  { ...holders, node_results_omitted: undefined },
  { ...holders, node_results: { [clusterNodes[0]]: [holderRecord] } },
  { ...holders, results: [] },
  { ...holders, results_omitted: 'see_node_results' },
  { ...holders, node_fingerprints: compactAudit.node_fingerprints },
]) assert.equal(holderPublic(invalid).error_code, 'access_audit_receipt_invalid');
const { accessAuditLimitReceipt } = await import('../src/mcp/access-audit-response.js');
const boundedReceipt = accessAuditLimitReceipt(clusterAudit.audit_id);
assert.deepEqual(resourceAudit({ ...boundedReceipt, rows: ['PRIVATE_ROW'] }), boundedReceipt);
assert.deepEqual(resourceAudit({ ...boundedReceipt, audit_id: 'PRIVATE_ID' }), accessAuditLimitReceipt());
