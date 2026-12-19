// The downstream MCP stdio reader has a 10 MiB hard frame buffer. Keep
// headroom for JSON-RPC encoding and host-side framing, including UTF-8.
export const ACCESS_AUDIT_MAX_BYTES = 8 * 1024 * 1024;
export const ACCESS_AUDIT_ID_HEADER = 'x-data-mcp-audit-id';
export const ACCESS_AUDIT_LIMIT_CODE = 'access_inspection_result_limit_exceeded';
const ACCESS_AUDIT_TOOLS = new Set([
  'inspect_ck_subjects_by_table', 'inspect_ck_resources_by_subject', 'audit_ck_default_role_baseline',
]);

export function isAccessAuditTool(name) {
  return ACCESS_AUDIT_TOOLS.has(name);
}

export function validAccessAuditId(value) {
  return typeof value === 'string' && /^access_audit_[a-f0-9]{32}$/.test(value) ? value : undefined;
}

export function accessAuditLimitReceipt(auditId) {
  const id = validAccessAuditId(auditId);
  return {
    status: 'error', result_class: 'inconclusive', verdict: 'inconclusive',
    error_code: ACCESS_AUDIT_LIMIT_CODE,
    ...(id ? { audit_id: id } : {}),
    message: '权限审计结果超过单次 MCP 回传容量，请缩小目标范围后重试',
  };
}

export function serializeAccessAuditMessage(message, auditId) {
  const frame = `${JSON.stringify(message)}\n`;
  if (Buffer.byteLength(frame, 'utf8') <= ACCESS_AUDIT_MAX_BYTES) return frame;
  const receipt = { jsonrpc: '2.0', id: message.id,
    result: { content: [{ type: 'text', text: JSON.stringify(accessAuditLimitReceipt(auditId)) }] } };
  return `${JSON.stringify(receipt)}\n`;
}
