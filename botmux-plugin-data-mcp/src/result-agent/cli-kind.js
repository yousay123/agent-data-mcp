// Explicit host configuration, never inferred from the outer orchestrator or
// a model-controlled executable name. Existing installations remain on Codex.
export function resultCliKind(runtimeConfig) {
  const kind = runtimeConfig.value('DATA_MCP_RESULT_CLI_KIND') || 'codex';
  if (!['codex', 'claude'].includes(kind)) throw new Error('result_agent_cli_kind_invalid');
  return kind;
}
