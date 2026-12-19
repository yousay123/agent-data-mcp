// Protocol metadata only. Never copy event bodies, arguments or arbitrary labels.
const REASONS = new Set([
  'line_too_long', 'json_parse_failed', 'init_duplicate', 'init_session_mismatch',
  'init_model_mismatch', 'init_tools_invalid', 'init_tool_not_allowed',
  'assistant_before_init', 'assistant_session_mismatch', 'tool_not_allowed',
  'tool_result_session_mismatch', 'result_before_init', 'result_session_mismatch',
  'result_not_string', 'event_processing_failed',
]);
const TYPES = new Set(['system', 'assistant', 'user', 'result', 'control_request',
  'control_response', 'stream_event', 'rate_limit_event', 'tool_progress', 'tool_use_summary', 'auth_status']);
const SUBTYPES = new Set(['init', 'success', 'error_during_execution', 'error_max_turns',
  'error_max_budget_usd', 'error_max_structured_output_retries', 'compact_boundary', 'status', 'api_retry']);

export function protocolEventTag(event) {
  return { type: TYPES.has(event?.type) ? event.type : 'unknown',
    ...(typeof event?.subtype === 'string' ? { subtype: SUBTYPES.has(event.subtype) ? event.subtype : 'unknown' } : {}) };
}
export function safeClaudeProtocolAudit(value) {
  if (!REASONS.has(value?.protocolRejectReason)) return {};
  const tool = value.protocolRejectTool;
  return { protocolRejectReason: value.protocolRejectReason,
    ...Object.fromEntries(['protocolRejectCount', 'protocolNonJsonLineCount']
      .filter(key => Number.isSafeInteger(value[key]) && value[key] >= 0).map(key => [key, Math.min(value[key], 50000)])),
    ...(['tool_not_allowed', 'init_tool_not_allowed'].includes(value.protocolRejectReason) && typeof tool === 'string'
      ? { protocolRejectTool: tool.slice(0, 64).replace(/[^A-Za-z0-9_.:-]/g, '_') } : {}),
    protocolEventSequence: Array.isArray(value.protocolEventSequence)
      ? value.protocolEventSequence.slice(-20).map(protocolEventTag) : [] };
}
export function claudeProtocolAudit(value) {
  const safe = safeClaudeProtocolAudit(value);
  return Object.fromEntries(Object.entries(safe).map(([key, value]) => [
    { protocolNonJsonLineCount: 'protocol_non_json_line_count', protocolRejectCount: 'protocol_reject_count', protocolRejectReason: 'protocol_reject_reason', protocolRejectTool: 'protocol_reject_tool',
      protocolEventSequence: 'protocol_event_sequence' }[key], value]));
}
