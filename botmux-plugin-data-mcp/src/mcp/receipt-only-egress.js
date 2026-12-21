import { toolFailureReceipt } from './validation-diagnostics.js';
import { protectedValidationWireFailure } from './protected-validation-failure.js';
import { createHash } from 'node:crypto';
import { ACCESS_AUDIT_LIMIT_CODE, accessAuditLimitReceipt, isAccessAuditTool } from './access-audit-response.js';

const CATALOG_TOOLS = new Set([
  'data_mcp_identity_probe', 'data_mcp_query_plan', 'search_metadata_snapshot',
]);
const ACCESS_AUDIT_FIELDS = new Set([
  'status', 'result_class', 'verdict', 'scope', 'scope_notice', 'audit_id', 'execution_identity',
  'cross_node_compared', 'expected_nodes', 'observed_nodes', 'ck_version', 'schema_fingerprint',
  'mode', 'target_tables', 'target_accounts', 'target_roles', 'anomalies', 'results', 'node_results',
  'differences', 'system_tables_projection', 'system_tables_schema_fingerprint',
  'system_tables_metadata_fingerprint', 'system_tables_distributed_fingerprint',
  'has_column_grants', 'error_code', 'node_errors', 'inconclusive_subjects', 'resource_metadata_anomalies',
  'identical_nodes', 'node_fingerprints', 'results_omitted', 'node_results_omitted',
]);
const ACCESS_AUDIT_ERROR_CODES = new Set([
  'access_audit_incomplete', 'access_inspection_incomplete', 'access_inspection_metadata_incomplete',
  'access_inspection_result_limit_exceeded', 'resource_metadata_incomplete', 'column_level_requires_review',
]);
const ACCESS_AUDIT_SUBJECT_FIELDS = new Set(['subject_type', 'subject_name']);
const ACCESS_AUDIT_RECORD_FIELDS = new Set([
  ...ACCESS_AUDIT_SUBJECT_FIELDS, 'target_table', 'permission_class', 'has_access', 'role_held',
  'active_by_default', 'source_scopes', 'role_paths', 'grant_option', 'has_column_grants',
  'granted_columns', 'excluded_columns', 'column_level_anomaly', 'record_type', 'subject_exists', 'access_type',
  'database', 'table', 'column', 'is_partial_revoke', 'resource_kind', 'source_subject_type',
  'source_subject_name', 'role_path', 'member_account', 'membership_type',
  'node', 'name', 'default_roles_all',
]);
const ACCESS_AUDIT_NODE_ERROR_FIELDS = new Set([
  ...ACCESS_AUDIT_SUBJECT_FIELDS, 'source_subject_type', 'source_subject_name',
  'node', 'reason', 'database', 'table',
]);
const ACCESS_AUDIT_DIFFERENCE_FIELDS = new Set(['item', 'present_on', 'missing_on']);
const ACCESS_AUDIT_PRESENCE_FIELDS = new Set(['database', 'table', 'kind', 'present_on', 'missing_on']);
const AUDIT_NODE_ID = /^node_[1-9][0-9]{0,2}_[1-9][0-9]{0,2}$/;

function hasOnlyFields(value, allowed) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => allowed.has(key));
}

function auditScalar(value) {
  return value === null || ['string', 'boolean', 'number'].includes(typeof value);
}

function auditRecord(value) {
  return hasOnlyFields(value, ACCESS_AUDIT_RECORD_FIELDS) && Object.values(value).every(field =>
    auditScalar(field) || (Array.isArray(field) && field.every(entry => typeof entry === 'string')));
}

function auditNodeFingerprint(rows) {
  // Audit records have scalar fields or string arrays. Sort object keys, keep
  // record order and array order, matching the service's ordered fingerprint.
  const hash = createHash('sha256');
  hash.update('[');
  for (const [index, row] of rows.entries()) {
    if (index) hash.update(',');
    hash.update(JSON.stringify(Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]]))));
  }
  hash.update(']');
  return hash.digest('hex');
}

function accessAuditBody(name, body) {
  const cluster = body.scope === 'configured_cluster';
  if ((!cluster && body.scope !== 'single_endpoint') || body.execution_identity !== 'caller_bound'
    || !hasOnlyFields(body, ACCESS_AUDIT_FIELDS)) return false;
  const safeArray = (value, accepts) => Array.isArray(value) && value.every(accepts);
  const unique = value => new Set(value).size === value.length;
  let nodes = new Set(['single_endpoint']);
  if (cluster) {
    if (!safeArray(body.expected_nodes, node => typeof node === 'string' && AUDIT_NODE_ID.test(node))
      || !unique(body.expected_nodes) || body.expected_nodes.length > 64
      || !safeArray(body.observed_nodes, node => body.expected_nodes.includes(node))
      || !unique(body.observed_nodes)) return false;
    nodes = new Set(body.expected_nodes);
    if (body.status === 'success' && (!nodes.size || body.observed_nodes.length !== nodes.size
      || body.cross_node_compared !== (nodes.size > 1))) return false;
  }
  const nodeId = node => nodes.has(node);
  const scopedRecord = entry => auditRecord(entry) && (entry.node === undefined || nodeId(entry.node));
  const baseline = name === 'audit_ck_default_role_baseline';
  if (baseline ? !safeArray(body.anomalies, scopedRecord) : !safeArray(body.results, scopedRecord)) return false;
  if (body.node_results !== undefined
    && (!hasOnlyFields(body.node_results, nodes)
      || !Object.values(body.node_results).every(rows => safeArray(rows, scopedRecord)))) return false;
  const compact = body.identical_nodes !== undefined || body.node_fingerprints !== undefined
    || body.results_omitted !== undefined || body.node_results_omitted !== undefined;
  if (compact) {
    if (!cluster || baseline || body.status !== 'success'
      || !body.node_results || Object.keys(body.node_results).length !== 1
      || !safeArray(body.identical_nodes, nodeId) || !unique(body.identical_nodes)
      || body.identical_nodes.length !== nodes.size
      || !hasOnlyFields(body.node_fingerprints, nodes) || Object.keys(body.node_fingerprints).length !== nodes.size
      || !Object.values(body.node_fingerprints).every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
      || new Set(Object.values(body.node_fingerprints)).size !== 1
      || !Array.isArray(body.differences) || body.differences.length !== 0) return false;
    const [representative, rows] = Object.entries(body.node_results)[0];
    const fingerprint = body.node_fingerprints[representative];
    if (name === 'inspect_ck_resources_by_subject') {
      if (body.results_omitted !== 'see_node_results' || body.node_results_omitted !== undefined
        || body.results.length !== 0 || auditNodeFingerprint(rows) !== fingerprint) return false;
    } else if (name === 'inspect_ck_subjects_by_table') {
      if (body.node_results_omitted !== 'see_results' || body.results_omitted !== undefined
        || rows.length !== 0 || auditNodeFingerprint(body.results) !== fingerprint) return false;
    } else return false;
  } else if (cluster && body.status === 'success' && !baseline
    && (!body.node_results || Object.keys(body.node_results).length !== nodes.size)) return false;
  if (body.differences !== undefined && !safeArray(body.differences, entry =>
    hasOnlyFields(entry, ACCESS_AUDIT_DIFFERENCE_FIELDS) && scopedRecord(entry.item)
      && safeArray(entry.present_on, nodeId) && safeArray(entry.missing_on, nodeId))) return false;
  if (cluster && name === 'inspect_ck_resources_by_subject' && body.status === 'success'
    && !Array.isArray(body.resource_metadata_anomalies)) return false;
  if (body.resource_metadata_anomalies !== undefined) {
    if (!cluster || name !== 'inspect_ck_resources_by_subject' || body.status !== 'success'
      || !safeArray(body.resource_metadata_anomalies, entry =>
        hasOnlyFields(entry, ACCESS_AUDIT_PRESENCE_FIELDS)
        && typeof entry.database === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.database)
        && typeof entry.table === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.table)
        && safeArray(entry.present_on, nodeId) && safeArray(entry.missing_on, nodeId)
        && entry.missing_on.length > 0
        && entry.present_on.length + entry.missing_on.length === nodes.size
        && new Set([...entry.present_on, ...entry.missing_on]).size === nodes.size
        && entry.kind === (entry.present_on.length ? 'partial_presence' : 'orphan_grant'))) return false;
    if (body.resource_metadata_anomalies.length && body.verdict !== 'partial') return false;
  }
  if (body.inconclusive_subjects !== undefined && !safeArray(body.inconclusive_subjects, entry =>
    hasOnlyFields(entry, ACCESS_AUDIT_SUBJECT_FIELDS) && Object.values(entry).every(auditScalar))) return false;
  if (body.node_errors !== undefined && !safeArray(body.node_errors, entry =>
    hasOnlyFields(entry, ACCESS_AUDIT_NODE_ERROR_FIELDS) && Object.values(entry).every(auditScalar)
      && (nodeId(entry.node) || entry.node === 'all' || (cluster && entry.node === 'cluster'))
      && typeof entry.reason === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(entry.reason))) return false;
  const nested = new Set([baseline ? 'anomalies' : 'results', 'node_results', 'differences', 'inconclusive_subjects', 'node_errors', 'resource_metadata_anomalies', 'identical_nodes', 'node_fingerprints']);
  if (!Object.entries(body).every(([key, value]) => nested.has(key) || auditScalar(value)
    || safeArray(value, entry => typeof entry === 'string'))) return false;
  if (body.status === 'success') return body.node_errors === undefined && body.error_code === undefined;
  return !baseline && body.status === 'error' && body.result_class === 'inconclusive' && body.verdict === 'inconclusive'
    && /^access_audit_[a-f0-9]{32}$/.test(body.audit_id ?? '') && ACCESS_AUDIT_ERROR_CODES.has(body.error_code)
    && body.results.length === 0 && body.node_errors?.length > 0;
}
const PERMISSION_METADATA_TABLES = new Set(['system.users', 'system.tables']);
const PERMISSION_METADATA_FIELDS = new Set([
  'status', 'datasource', 'query_id', 'columns', 'rows', 'row_count', 'truncated',
  'truncation_uncertain', 'user_limit_reached', 'effective_limit', 'permission_metadata_table', 'permission_metadata_kind',
]);
const SAFE_STATUSES = new Set([
  'submitted', 'pending', 'delivered', 'failed', 'unknown', 'host_status_required',
]);
const SUBMISSION_TOOLS = new Set([
  'run_query_for_user', 'deliver_query_result_for_user', 'continue_query_result_for_user',
  'get_query_delivery_status_for_user', 'inspect_registered_resources_for_user',
]);
const DELIVERY_ADMISSION_TOOLS = new Set([
  'deliver_query_result_for_user', 'continue_query_result_for_user', 'get_query_delivery_status_for_user',
]);
const DELIVERY_ADMISSION_CODES = new Set([
  'protected_result_host_required', 'invalid_result_delivery_policy',
  'trusted_human_or_schedule_required', 'schedule_turn_identity_mismatch', 'schedule_turn_source_mismatch',
]);

function deliveryAdmissionReceipt(name, body) {
  if (!DELIVERY_ADMISSION_TOOLS.has(name) || !['error', 'validation_error'].includes(body?.status)) return null;
  const code = body.error_code ?? (body.issues?.length === 1 ? body.issues[0]?.code : undefined);
  if (!DELIVERY_ADMISSION_CODES.has(code)) return null;
  if (code === 'protected_result_host_required') {
    return { status: 'failed', error_code: code,
      message: '当前话题未启用受保护投递，查询未开始。若话题创建于切换双模型之前，请新开话题提问。新话题仍报错时，请联系管理员检查宿主配置。' };
  }
  return { status: 'failed', error_code: code };
}

// Refresh is a control operation, not a business-result delivery. Keep its
// bounded metadata and fixed diagnostics without opening the generic egress.
const SNAPSHOT_STATUSES = new Set(['success', 'error', 'validation_error', 'not_found', 'failed', 'unknown']);
const SNAPSHOT_ERROR_CODES = new Set([
  'missing_trusted_union_id', 'metadata_snapshot_schedule_identity_required',
  'metadata_snapshot_service_error', 'metadata_snapshot_service_unreachable',
  'metadata_snapshot_catalog_invalid', 'metadata_snapshot_dir_permissions',
  'metadata_snapshot_directory_unavailable', 'metadata_snapshot_empty',
  'metadata_snapshot_file_missing', 'metadata_snapshot_file_permissions',
  'metadata_snapshot_file_unavailable', 'metadata_snapshot_file_write_failed',
  'metadata_snapshot_hash_mismatch', 'metadata_snapshot_lock_unavailable',
  'metadata_snapshot_manifest_invalid', 'metadata_snapshot_missing',
  'metadata_snapshot_partition_invalid', 'metadata_snapshot_partition_mismatch',
  'metadata_snapshot_partition_stale', 'metadata_snapshot_pointer_write_failed',
  'metadata_snapshot_public_key_invalid', 'metadata_snapshot_publish_failed',
  'metadata_snapshot_refresh_in_progress', 'metadata_snapshot_required_field_missing',
  'metadata_snapshot_root_overlap', 'metadata_snapshot_row_count_mismatch',
  'metadata_snapshot_row_limit_exceeded', 'metadata_snapshot_schema_mismatch',
  'metadata_snapshot_schema_unsupported', 'metadata_snapshot_signature_invalid',
  'metadata_snapshot_signing_key_invalid', 'metadata_snapshot_signing_key_missing',
  'metadata_snapshot_source_mismatch', 'metadata_snapshot_source_query_failed',
  'metadata_snapshot_source_table_invalid', 'metadata_snapshot_source_table_missing',
  'metadata_snapshot_stale', 'metadata_snapshot_timestamp_invalid',
  'metadata_snapshot_unsafe_path', 'metadata_snapshot_unsupported_datasource',
  'metadata_snapshot_version_mismatch',
]);

function snapshotReceipt(body, caller) {
  const status = SNAPSHOT_STATUSES.has(body?.status) ? body.status : 'unknown';
  const receipt = { status };
  if (status === 'success') {
    const version = typeof body.version === 'string' && /^\d{8}T\d{6}Z-[a-f0-9]{8}$/.test(body.version);
    const partition = typeof body.partition === 'string' && /^\d{8}$/.test(body.partition);
    const count = Number.isSafeInteger(body.row_count) && body.row_count >= 0;
    const hash = typeof body.catalog_sha256 === 'string' && /^[a-f0-9]{64}$/.test(body.catalog_sha256);
    if (!(version && partition && count && hash)) {
      receipt.status = 'unknown';
      receipt.error_code = 'metadata_snapshot_receipt_invalid';
    } else {
      Object.assign(receipt, { version: body.version, partition: body.partition,
        row_count: body.row_count, catalog_sha256: body.catalog_sha256 });
      if (typeof body.source_table === 'string'
        && /^[A-Za-z_][A-Za-z0-9_]{0,127}\.[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(body.source_table)) {
        receipt.source_table = body.source_table;
      }
    }
  } else {
    const codes = [body?.error_code,
      ...(Array.isArray(body?.issues) ? body.issues.map(issue => issue?.code) : [])]
      .filter(code => SNAPSHOT_ERROR_CODES.has(code));
    if (codes.length) receipt.error_code = codes[0];
    else if (status !== 'unknown') receipt.error_code = 'metadata_snapshot_refresh_error';
  }
  // Provenance comes from the Gateway context, never an upstream body echo.
  if (caller) {
    const audit = {};
    if (['schedule_creator', 'user_message'].includes(caller.callerSource)) audit.caller_source = caller.callerSource;
    if (['user', 'bot', 'system'].includes(caller.senderType)) audit.sender_type = caller.senderType;
    for (const [target, source] of [['task_id', 'taskId'], ['turn_id', 'turnId']]) {
      if (typeof caller[source] === 'string' && /^[A-Za-z0-9:_-]{1,200}$/.test(caller[source])) audit[target] = caller[source];
    }
    if (typeof caller.capturedAt === 'string'
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(caller.capturedAt)) audit.captured_at = caller.capturedAt;
    if (Object.keys(audit).length) receipt.audit_context = audit;
  }
  return receipt;
}

function catalogFields(value, fields) {
  return Object.fromEntries(fields.flatMap(key => typeof value?.[key] === 'string'
    ? [[key, value[key]]] : []));
}

function dlcCatalog(body) {
  return {
    status: 'success', datasource: 'dlc',
    candidates: (Array.isArray(body.candidates) ? body.candidates : []).map(table => ({
      ...catalogFields(table, ['full_name', 'description']),
      partition_fields: (Array.isArray(table?.partition_fields) ? table.partition_fields : [])
        .filter(value => typeof value === 'string'),
      columns: (Array.isArray(table?.columns) ? table.columns : []).map(column =>
        catalogFields(column, ['name', 'type', 'description'])),
      authoritative: table?.authoritative === true,
    })),
    requires_confirmation: body.requires_confirmation === true,
  };
}

export function receiptOnlyEnabled(modelMode, caller, policy = '') {
  return modelMode === 'dual' && (policy === 'receipt-only'
    || (!policy && Array.isArray(caller?.hostCapabilities)
      && caller.hostCapabilities.includes('result_delivery_receipt_only_v1')));
}

export function receiptOnlyPayload(name, body, caller) {
  if (name === 'refresh_metadata_snapshot') return snapshotReceipt(body, caller);
  if (SUBMISSION_TOOLS.has(name)) return deliveryAdmissionReceipt(name, body) ?? { status: 'submitted' };
  if (name === 'validate_sql_for_user') {
    return body?.status === 'success' && typeof body.query_plan_id === 'string'
      ? { status: 'success', query_plan_id: body.query_plan_id }
      : protectedValidationWireFailure(body, caller);
  }
  if (['error', 'validation_error', 'failed', 'not_found'].includes(body?.status)) return toolFailureReceipt(body);
  const result = { status: SAFE_STATUSES.has(body?.status) ? body.status : 'unknown' };
  if (/^data-(?:result(?:-error)?|followup)-[a-f0-9-]{36}$/.test(body?.deliveryId ?? '')) {
    result.deliveryId = body.deliveryId;
  }
  if (body?.status === 'host_status_required') result.pluginId = body.pluginId;
  if (/^om_[A-Za-z0-9_-]{1,200}$/.test(body?.messageId ?? '')) result.messageId = body.messageId;
  if (Array.isArray(body?.attachmentMessageIds)) {
    const references = body.attachmentMessageIds.filter(value => /^om_[A-Za-z0-9_-]{1,200}$/.test(value));
    if (references.length) result.attachmentMessageIds = references;
  }
  return result;
}

export function receiptOnlyToolResult(name, result, caller) {
  if (CATALOG_TOOLS.has(name)) return result;
  let body;
  try { body = JSON.parse(result?.content?.[0]?.text); } catch { body = {}; }
  if (isAccessAuditTool(name)) {
    if (body && accessAuditBody(name, body)) return { content: [result.content[0]] };
    if (body?.status === 'error' && body.error_code === ACCESS_AUDIT_LIMIT_CODE) {
      return { content: [{ type: 'text', text: JSON.stringify(accessAuditLimitReceipt(body.audit_id)) }] };
    }
    if (body?.status === 'success') body = { status: 'error', error_code: 'access_audit_receipt_invalid' };
  }
  if (name === 'run_ck_permission_metadata_for_user' && body?.status === 'success') {
    // This marker is issued only by the dedicated service endpoint. Never
    // infer permission metadata from model input or rows returned by run-query.
    const legacy = body.permission_metadata_kind === undefined && PERMISSION_METADATA_TABLES.has(body.permission_metadata_table);
    const configured = body.permission_metadata_kind === 'configured_mapping'
      && typeof body.permission_metadata_table === 'string'
      && /^[A-Za-z_][A-Za-z0-9_]{0,127}\.[A-Za-z_][A-Za-z0-9_]{0,127}$/u.exec(body.permission_metadata_table)?.[0] === body.permission_metadata_table;
    if ((legacy || configured) && body.datasource === 'tchouse-c'
      && Object.keys(body).every(key => PERMISSION_METADATA_FIELDS.has(key))
      && Array.isArray(body.columns) && Array.isArray(body.rows) && body.row_count === body.rows.length) {
      return { content: [result.content[0]] };
    }
    body = { status: 'error', error_code: 'permission_metadata_receipt_invalid' };
  }
  if (name === 'search_dlc_tables_for_user' && body?.status === 'success') {
    return { content: [{ type: 'text', text: JSON.stringify(dlcCatalog(body)) }] };
  }
  const deliveryAdmission = deliveryAdmissionReceipt(name, body);
  const hostDelivery = result?._meta?.botmuxHostDelivery;
  if (deliveryAdmission && !hostDelivery && name !== 'get_query_delivery_status_for_user') {
    process.stderr.write(`[data-mcp] protected delivery rejected phase=admission tool=${name} code=${deliveryAdmission.error_code}\n`);
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(hostDelivery && deliveryAdmission
      ? { status: 'submitted' } : receiptOnlyPayload(name, body, caller)) }],
    ...(result?._meta?.botmuxHostDelivery ? { _meta: { botmuxHostDelivery: result._meta.botmuxHostDelivery } } : {}),
  };
}
