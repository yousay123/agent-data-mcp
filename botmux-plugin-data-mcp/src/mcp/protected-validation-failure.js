// Fixed fallback text; detailed SQL diagnostics come only from the service-masked field.
const SUMMARIES = Object.freeze({
  sql_error: 'SQL expression is invalid',
  parse_error: 'SQL syntax is invalid',
  permission_denied: 'Query permission denied',
  datasource_error: 'Data source returned an error',
  datasource_unreachable: 'Data source connection failed',
  datasource_timeout: 'Data source request timed out',
  resource_limit_exceeded: 'Query resource limit exceeded',
  internal_error: 'Validation service internal error',
});
// Ordinary tool failures share the existing fixed diagnostic summaries.
// Keep the validation wire catalogue unchanged for older host consumers.
const TOOL_SUMMARIES = Object.freeze({
  ...SUMMARIES,
  unsupported_datasource: 'Data source is not enabled',
  data_mcp_service_unreachable: 'Data service connection failed',
  data_mcp_service_error: 'Data service request failed',
  metadata_snapshot_service_unreachable: 'Data service connection failed',
  metadata_snapshot_service_error: 'Data service request failed',
  access_audit_service_unreachable: 'Data service connection failed',
  access_audit_service_error: 'Data service request failed',
  isolated_delivery_required: 'This query requires protected delivery through deliver_query_result_for_user',
});

export function protectedToolFailure(body) {
  const code = body?.error_code ?? (Array.isArray(body?.issues) && body.issues.length === 1 ? body.issues[0]?.code : undefined);
  if (typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code)) {
    return { status: 'error', error_code: code,
      message: Object.hasOwn(TOOL_SUMMARIES, code) ? TOOL_SUMMARIES[code] : 'Data request failed' };
  }
  return { status: 'error', error_code: 'request_failed', message: 'Data request failed' };
}

const FIELDS = new Set(['status', 'issue_codes', 'ck_error_name', 'ck_error_code', 'retryable', 'masked_message', 'sql_identifiers']);
const SQL_IDENTIFIER_ERRORS = new Set([
  'UNKNOWN_IDENTIFIER', 'UNKNOWN_FUNCTION', 'UNKNOWN_AGGREGATE_FUNCTION', 'UNKNOWN_TABLE',
  'UNKNOWN_DATABASE', 'NO_SUCH_COLUMN_IN_TABLE', 'MISSING_COLUMNS', 'AMBIGUOUS_COLUMN_NAME',
]);
function sqlIdentifiers(value, name) {
  if (!SQL_IDENTIFIER_ERRORS.has(name) || !Array.isArray(value) || !value.length || value.length > 3
    || value.some(item => typeof item !== 'string'
      || /^[A-Za-z_][A-Za-z0-9_]{0,127}(?:\.[A-Za-z_][A-Za-z0-9_]{0,127})?$/u.exec(item)?.[0] !== item)) return undefined;
  return [...new Set(value)];
}
const engineName = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value);
const unavailable = () => ({ status: 'validation_error' });

function projectFlat(body) {
  if (Object.keys(body).some(key => !FIELDS.has(key)) || body.status !== 'validation_error'
    || !Array.isArray(body.issue_codes) || !body.issue_codes.length || body.issue_codes.length > 32
    || body.issue_codes.some(code => typeof code !== 'string' || !Object.hasOwn(SUMMARIES, code)) || typeof body.retryable !== 'boolean'
    || (Object.hasOwn(body, 'ck_error_name') && !engineName(body.ck_error_name))
    || (Object.hasOwn(body, 'ck_error_code') && !Number.isSafeInteger(body.ck_error_code))) {
    return unavailable();
  }
  const codes = [...new Set(body.issue_codes)].sort();
  const fallback = codes.length === 1 ? SUMMARIES[codes[0]] : 'Validation failed with multiple issue classes';
  const message = typeof body.masked_message === 'string' && body.masked_message.length > 0
    && body.masked_message.length <= 300 ? body.masked_message : fallback;
  const identifiers = sqlIdentifiers(body.sql_identifiers, body.ck_error_name);
  return {
    status: 'validation_error', issue_codes: codes,
    ...(identifiers ? { sql_identifiers: identifiers } : {}),
    ...(Object.hasOwn(body, 'ck_error_name') ? { ck_error_name: body.ck_error_name } : {}),
    ...(Object.hasOwn(body, 'ck_error_code') ? { ck_error_code: body.ck_error_code } : {}),
    retryable: body.retryable, masked_message: message,
  };
}

function projectValidationFailure(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.status !== 'validation_error') return unavailable();
  if (Object.hasOwn(body, 'issue_codes')) return projectFlat(body);
  const issues = Array.isArray(body.issues) ? body.issues : [];
  if (!issues.length || issues.length > 32 || body.omitted_issue_count > 0) return unavailable();
  for (const issue of issues) {
    if (!issue || typeof issue.code !== 'string' || !Object.hasOwn(SUMMARIES, issue.code)
      || (issue.ck_error_name != null && !engineName(issue.ck_error_name))
      || (issue.ck_error_code != null && !Number.isSafeInteger(issue.ck_error_code))
      || (issue.retryable != null && typeof issue.retryable !== 'boolean')) {
      return unavailable();
    }
  }
  const common = key => {
    const values = [...new Set(issues.map(issue => issue[key]).filter(value => value != null))];
    return values.length === 1 ? values[0] : undefined;
  };
  const name = common('ck_error_name');
  const code = common('ck_error_code');
  const message = common('masked_message');
  const supplied = issues.filter(issue => issue.sql_identifiers != null);
  const identifiers = supplied.length && supplied.every(issue => sqlIdentifiers(issue.sql_identifiers, issue.ck_error_name))
    ? sqlIdentifiers([...new Set(supplied.flatMap(issue => issue.sql_identifiers))], name) : undefined;
  return projectFlat({
    status: 'validation_error', issue_codes: issues.map(issue => issue.code),
    ...(name !== undefined ? { ck_error_name: name } : {}),
    ...(code !== undefined ? { ck_error_code: code } : {}),
    ...(message !== undefined ? { masked_message: message } : {}),
    ...(identifiers ? { sql_identifiers: identifiers } : {}),
    retryable: issues.every(issue => issue.retryable === true),
  });
}

function usesGenericProjection(caller) {
  return caller?.source === 'gateway_meta' && Array.isArray(caller.hostCapabilities)
    && caller.hostCapabilities.includes('protected_status_projection_v1');
}

export function protectedValidationFailure(body, caller) {
  const result = projectValidationFailure(body);
  if (!usesGenericProjection(caller) && (!Array.isArray(caller?.hostCapabilities)
    || !caller.hostCapabilities.includes('validation_sql_identifiers_v1'))) delete result.sql_identifiers;
  return result;
}

// Select the host-bound wire format only at final egress. Earlier service
// processing continues to use the legacy normalized receipt, which avoids
// projecting already-renamed fields through the legacy allowlist a second time.
export function protectedValidationWireFailure(body, caller) {
  const result = protectedValidationFailure(body, caller);
  const capabilities = caller?.hostCapabilities;
  if (!usesGenericProjection(caller)) return result;
  // The two projection contracts must be mutually exclusive. Incomplete
  // receipts fail closed at either host projector if the host disagrees.
  if (capabilities.includes('validation_sql_identifiers_v1')) return unavailable();
  if (!result.issue_codes) return result;

  const { ck_error_name, ck_error_code, sql_identifiers, ...fields } = result;
  return {
    ...fields,
    ...(ck_error_name !== undefined ? { engine_error_name: ck_error_name } : {}),
    ...(ck_error_code !== undefined ? { engine_error_code: ck_error_code } : {}),
    // The declared host projection independently binds these bounded names
    // to both the original and forwarded SQL, only for analysis-time errors.
    ...(sql_identifiers && fields.issue_codes.length === 1 && fields.issue_codes[0] === 'sql_error'
      ? { sql_identifiers } : {}),
    // The host reconstructs this fixed text without service-provided wording.
    masked_message: fields.issue_codes.length === 1
      ? SUMMARIES[fields.issue_codes[0]] : 'Validation failed with multiple issue classes',
  };
}
