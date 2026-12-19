import assert from 'node:assert/strict';
import { serviceMaskedMessages } from './test-validation-mask-fixture.mjs';
import { safeValidationDiagnostics, validationExceptionGuidance, validationFailureReceipt } from '../src/mcp/validation-diagnostics.js';

// Independently constructed scalars/canaries; no incident SQL, records or IDs.
const probeId = `metadata_probe_query_${'ab'.repeat(16)}`;
const marker = 'SYNTHETIC_PRIVATE_DIAGNOSTIC';
const issue = {
  code: 'sql_error', severity: 'error', message: marker, suggested_action: marker,
  ck_error_name: 'NO_COMMON_TYPE', ck_error_code: 386, http_status: 500,
  failure_stage: 'query_access_probe', probe_query_id: probeId, retryable: false,
  elapsed_ms: 125,
};
assert.deepEqual(safeValidationDiagnostics(issue), {
  failure_stage: 'query_access_probe', probe_query_id: probeId,
  http_status: 500, ck_error_code: 386, ck_error_name: 'NO_COMMON_TYPE', retryable: false,
  elapsed_ms: 125,
});
const safe = validationFailureReceipt({ status: 'validation_error', issues: [issue], rows: [marker], tables: [marker] });
const {masked_message:safeMessage,...structured}=safe;
assert.deepEqual(structured, {status:'validation_error',issue_codes:['sql_error'],ck_error_code:386,ck_error_name:'NO_COMMON_TYPE',retryable:false});
assert.equal(typeof safeMessage,'string');assert(safeMessage.length>0);
assert(!JSON.stringify(safe).includes(marker));
assert.equal(validationExceptionGuidance({ ...issue, retryable: true }).retryable, false);

for (const [key, invalid] of [
  ['failure_stage', marker], ['probe_query_id', marker], ['probe_query_id', `${probeId}\n`],
  ['http_status', '500'], ['http_status', 600], ['http_status', NaN],
  ['ck_error_code', '386'], ['ck_error_code', 1.5],
  ['ck_error_code', Number.MAX_SAFE_INTEGER + 1], ['ck_error_name', 'invalid name'],
  ['ck_error_name', { toString: () => 'NO_COMMON_TYPE' }], ['retryable', 'true'],
  ['elapsed_ms', '125'], ['elapsed_ms', -1], ['elapsed_ms', Infinity], ['elapsed_ms', 86400001],
]) {
  assert(!Object.hasOwn(safeValidationDiagnostics({ ...issue, [key]: invalid }), key), key);
}
for (const value of [null, [], {}, { code: '__proto__' }, { code: marker }]) {
  assert.equal(validationExceptionGuidance(value), undefined);
  assert.deepEqual(validationFailureReceipt({ issues: [value] }), { status: 'validation_error' });
}
for (const [code, name, retryable] of [
  ['sql_error', 'NO_COMMON_TYPE', false],
  ['resource_limit_exceeded', 'MEMORY_LIMIT_EXCEEDED', false],
  ['resource_limit_exceeded', 'TOO_MANY_SIMULTANEOUS_QUERIES', true],
  ['resource_limit_exceeded', 'TIMEOUT_EXCEEDED', false],
  ['resource_limit_exceeded', 'TOO_SLOW', false],
  ['resource_limit_exceeded', 'QUOTA_EXCEEDED', false],
  ['resource_limit_exceeded', 'TOO_MANY_ROWS_OR_BYTES', false],
  ['permission_denied', 'ACCESS_DENIED', false],
  ['datasource_unreachable', undefined, true],
  ['datasource_timeout', undefined, true],
  ['datasource_error', undefined, false],
  ['internal_error', undefined, false],
]) {
  const result = validationFailureReceipt({ status:'validation_error', issues: [{ ...issue, code, ck_error_name: name, retryable: true }] });
  assert.deepEqual(result.issue_codes, [code]);
  assert.equal(result.retryable, true);
  assert(!JSON.stringify(result).includes(marker));
}
console.log('validation diagnostics: controlled identity, retry policy and hostile-field rejection passed');

assert.equal(safeValidationDiagnostics({ck_error_name:'SYNTHETIC_FUTURE_ENGINE_ERROR',ck_error_code:1000001}).ck_error_name,'SYNTHETIC_FUTURE_ENGINE_ERROR');
assert.equal(safeValidationDiagnostics({ck_error_code:-1}).ck_error_code,-1);
const { readFileSync } = await import('node:fs');
const { maskValidationMessage } = await import('../src/mcp/validation-message-mask.js');
const vectors = JSON.parse(readFileSync(new URL('../../tests/fixtures/validation-mask-vectors.json', import.meta.url), 'utf8'));
const serviceMessages = serviceMaskedMessages(vectors);
for (const [index, vector] of vectors.entries()) {
  const masked = maskValidationMessage(vector.error, vector.sql);
  assert(masked, vector.name);
  for (const value of vector.absent) assert(!masked.includes(value), `${vector.name}: ${value}`);
  for (const value of vector.present) assert(masked.includes(value), `${vector.name}: ${value}`);
  assert.equal(maskValidationMessage(masked, vector.sql), masked, vector.name);
  const serviceMasked = serviceMessages[index];
  assert.equal(serviceMasked, masked, vector.name);
  const flat = validationFailureReceipt({status:'validation_error',issues:[{...issue,masked_message:serviceMasked}]});
  assert.equal(flat.masked_message,serviceMasked,vector.name);
  assert.deepEqual(validationFailureReceipt(flat),flat,'flat projection remains idempotent');
  for (const value of vector.absent) assert(!flat.masked_message.includes(value),vector.name);
}
for (const patch of [{ck_error_name:'bad name'}, {ck_error_code:'386'}, {extra:'SYNTHETIC_PRIVATE'}, {issue_codes:['unknown_field']}, {retryable:'yes'}]) {
  assert.deepEqual(validationFailureReceipt({...safe,...patch}),{status:'validation_error'});
}
console.log('request-bound masking vectors and strict protected failure format passed');

// Missing, malformed or oversized text cannot displace the fixed fallback.
for (const message of [undefined, null, '', 42, {}, 'x'.repeat(301)]) {
  assert.equal(validationFailureReceipt({...safe,masked_message:message}).masked_message,safeMessage);
  assert.equal(validationFailureReceipt({status:'validation_error',issues:[{...issue,masked_message:message}]}).masked_message,safeMessage);
}
const boundary = 'Unknown identifier ' + 's'.repeat(281);
assert.equal(boundary.length,300);
for (const message of ['Unknown identifier synthetic_column',boundary]) {
  assert.equal(validationFailureReceipt({...safe,masked_message:message}).masked_message,message);
  assert.equal(validationFailureReceipt({status:'validation_error',issues:[{...issue,masked_message:message}]}).masked_message,message);
}
const distinct=validationFailureReceipt({status:'validation_error',issues:[
  {...issue,masked_message:'Unknown identifier synthetic_left'},
  {...issue,masked_message:'Unknown identifier synthetic_right'},
]});
assert.equal(distinct.masked_message,safeMessage,'incompatible per-issue texts use the category fallback');
console.log('service-masked literals, identifiers, flat/nested round-trip and message length fallback passed');

// Wire-level A' contract. Names and SQL are independently synthetic.
const { serviceIdentifierIssues } = await import('./test-validation-mask-fixture.mjs');
const { receiptOnlyToolResult } = await import('../src/mcp/receipt-only-egress.js');
const capableCaller = { hostCapabilities: ['result_delivery_receipt_only_v1', 'validation_sql_identifiers_v1'] };
const withSqlIdentifiers = body => validationFailureReceipt(body, capableCaller);
const identifierCases = JSON.parse(readFileSync(new URL('../../tests/fixtures/sql-error-identifiers.json', import.meta.url), 'utf8'));
for (const [index, actual] of serviceIdentifierIssues(identifierCases).entries()) {
  const expected = identifierCases[index].expected;
  const nested = { status: 'validation_error', issues: [actual] };
  const flat = withSqlIdentifiers(nested);
  assert.deepEqual(flat.sql_identifiers, expected ?? undefined, identifierCases[index].name);
  assert.deepEqual(withSqlIdentifiers(flat), flat, 'flat identifiers remain idempotent');
  // The final receipt-only projection must not discard the optional field.
  const projected = receiptOnlyToolResult('validate_sql_for_user', { content: [{ type: 'text', text: JSON.stringify(flat) }] }, capableCaller);
  assert.deepEqual(JSON.parse(projected.content[0].text).sql_identifiers, expected ?? undefined);
}
const identifierBase = { status: 'validation_error', issue_codes: ['sql_error'], ck_error_name: 'UNKNOWN_IDENTIFIER',
  retryable: false, masked_message: 'Unknown identifier [redacted]' };
const safeIdentifiers = ['synthetic_name', 'synthetic_db.synthetic_table'];
assert.deepEqual(withSqlIdentifiers({ ...identifierBase, sql_identifiers: safeIdentifiers }).sql_identifiers, safeIdentifiers);
for (const invalid of [null, {}, 'synthetic_name', [12], ['bad-name'], ['value\n'], ['a.b.c'], ['x'.repeat(129)], ['1name'], ['a', 'b', 'c', 'd']]) {
  const result = withSqlIdentifiers({ ...identifierBase, sql_identifiers: invalid });
  assert.deepEqual(result, identifierBase, 'only the malformed new field is discarded');
  assert.deepEqual(withSqlIdentifiers({ status: 'validation_error', issues: [{code:'sql_error',...identifierBase, sql_identifiers:invalid}] }), identifierBase);
}
for (const name of ['CANNOT_PARSE_TEXT', 'FUNCTION_THROW_IF_VALUE_IS_NON_ZERO', 'SYNTHETIC_UNKNOWN']) {
  const result = withSqlIdentifiers({ ...identifierBase, ck_error_name: name, sql_identifiers: safeIdentifiers });
  assert.equal(result.ck_error_name, name); assert(!Object.hasOwn(result, 'sql_identifiers'));
  assert.equal(result.masked_message, identifierBase.masked_message);
}
for (const name of ['UNKNOWN_IDENTIFIER','UNKNOWN_FUNCTION','UNKNOWN_AGGREGATE_FUNCTION','UNKNOWN_TABLE',
  'UNKNOWN_DATABASE','NO_SUCH_COLUMN_IN_TABLE','MISSING_COLUMNS','AMBIGUOUS_COLUMN_NAME']) {
  assert.deepEqual(withSqlIdentifiers({...identifierBase,ck_error_name:name,sql_identifiers:['x'.repeat(128)]}).sql_identifiers,['x'.repeat(128)]);
}
console.log('SQL identifiers: service lexical binding, fixed error classes, nested/flat egress, bounded optional field and unchanged masked message passed');
const longestQualified = 'd'.repeat(128) + '.' + 't'.repeat(128);
assert.deepEqual(withSqlIdentifiers({...identifierBase,sql_identifiers:[longestQualified]}).sql_identifiers,[longestQualified]);
const nestedIdentifiers = ids => ({status:'validation_error',issues:ids.map(sql_identifiers=>({code:'sql_error',...identifierBase,sql_identifiers}))});
assert.deepEqual(withSqlIdentifiers(nestedIdentifiers([['synthetic_a'],['synthetic_b']])).sql_identifiers,['synthetic_a','synthetic_b']);
assert(!Object.hasOwn(withSqlIdentifiers(nestedIdentifiers([['a','b'],['c','d']])),'sql_identifiers'));
assert(!Object.hasOwn(withSqlIdentifiers(nestedIdentifiers([['synthetic_a'],['bad-name']])),'sql_identifiers'));

const capabilityInput = {...identifierBase, ck_error_code:47, sql_identifiers:safeIdentifiers};
const supported = validationFailureReceipt(capabilityInput, capableCaller);
const {sql_identifiers: omittedIdentifiers, ...legacyFields} = supported;
assert.deepEqual(omittedIdentifiers, safeIdentifiers);
for (const oldCaller of [undefined, {}, {hostCapabilities:[]}, {hostCapabilities:['result_delivery_receipt_only_v1']},
  {hostCapabilities:'validation_sql_identifiers_v1'}]) {
  assert.deepEqual(validationFailureReceipt(capabilityInput, oldCaller), legacyFields, 'all legacy fields remain identical');
  for (const input of [capabilityInput, {status:'validation_error',issues:[{code:'sql_error',...capabilityInput}]}]) {
    const result = receiptOnlyToolResult('validate_sql_for_user', {content:[{type:'text',text:JSON.stringify(input)}]}, oldCaller);
    assert.deepEqual(JSON.parse(result.content[0].text), legacyFields, 'receipt-only legacy host gets no unknown field');
  }
}
assert.deepEqual(JSON.parse(receiptOnlyToolResult('validate_sql_for_user',
  {content:[{type:'text',text:JSON.stringify(capabilityInput)}]}, capableCaller).content[0].text), supported);

// Check the shipped administrator template against the effective plugin wire format.
const policy = JSON.parse(readFileSync(new URL('../src/mcp/protected-result-tools.example.json', import.meta.url), 'utf8'))['data-mcp'];
const projection = policy.tools.validate_sql_for_user.projection;
for (const [code, summary] of Object.entries(projection.issueSummaries)) {
  const result = validationFailureReceipt({ status:'validation_error', issues:[{code, retryable:false}] });
  assert.deepEqual(result.issue_codes, [code]);
  assert.equal(result.masked_message, summary);
}
assert.equal(validationFailureReceipt({status:'validation_error',issues:[
  {code:'sql_error',retryable:false},{code:'parse_error',retryable:false},
]}).masked_message, projection.multipleIssuesSummary);
const planPattern = new RegExp('^(?:' + projection.successFields.query_plan_id.pattern + ')$');
assert(planPattern.test('qplan_' + 'a'.repeat(32)));
assert(!planPattern.test('qplan_' + 'a'.repeat(31)));
const genericCaller = {source:'gateway_meta', hostCapabilities:['result_delivery_receipt_only_v1','protected_status_projection_v1']};
const genericReceipt = (body, caller = genericCaller) => JSON.parse(receiptOnlyToolResult(
  'validate_sql_for_user',{content:[{type:'text',text:JSON.stringify(body)}]},caller,
).content[0].text);
const generic = genericReceipt(capabilityInput);
assert.deepEqual(generic, {
  status:'validation_error',issue_codes:['sql_error'],engine_error_name:'UNKNOWN_IDENTIFIER',
  engine_error_code:47,sql_identifiers:safeIdentifiers,retryable:false,masked_message:projection.issueSummaries.sql_error,
});
for (const [name, field] of Object.entries(projection.diagnosticFields)) {
  const value = generic[name];
  assert(value !== undefined);
  if (field.type === 'string')assert(new RegExp('^(?:' + field.pattern + ')$').test(value));
  if (field.type === 'integer')assert(Number.isSafeInteger(value));
  if (field.type === 'string[]') {
    assert(Array.isArray(value) && value.length <= field.maxItems);
    assert(value.every(item => item.length <= field.maxItemLength
      && new RegExp('^(?:' + field.pattern + ')$').test(item)));
    assert(field.when.values.includes(generic[field.when.field]));
    assert(generic.issue_codes.every(code => field.issueCodes.includes(code)));
  }
}
// A trusted generic caller retains validated names through both service and final egress.
for (const body of [capabilityInput, {status:'validation_error', issues:[{code:'sql_error',...capabilityInput}]}]) {
  const intermediate = validationFailureReceipt(body, genericCaller);
  assert.deepEqual(intermediate, supported);
  assert.deepEqual(genericReceipt(intermediate), generic);
}
assert.deepEqual(genericReceipt({...capabilityInput,sql_identifiers:[longestQualified]}).sql_identifiers,[longestQualified]);
for (const patch of [
  {sql_identifiers:['invalid-name']}, {sql_identifiers:['a','b','c','d']},
  {ck_error_name:'MEMORY_LIMIT_EXCEEDED'}, {issue_codes:['permission_denied']},
  {issue_codes:['sql_error','datasource_error']},
]) assert(!Object.hasOwn(genericReceipt({...capabilityInput,...patch}),'sql_identifiers'));
assert.equal(genericReceipt(capabilityInput,{...genericCaller,source:'legacy_env'}).sql_identifiers,undefined);
assert.deepEqual(genericReceipt({ ...capabilityInput, unexpected:marker }), {status:'validation_error'});
assert.deepEqual(genericReceipt(capabilityInput,{...genericCaller,hostCapabilities:[
  ...genericCaller.hostCapabilities,'validation_sql_identifiers_v1',
]}),{status:'validation_error'},'conflicting host projection markers fail closed');
assert.deepEqual(genericReceipt(capabilityInput,{hostCapabilities:genericCaller.hostCapabilities}),legacyFields,
  'generic capability must arrive in normalized Gateway caller context');
assert.deepEqual(genericReceipt(capabilityInput,capableCaller),supported,
  'legacy callers retain the established diagnostic fields and identifiers');
