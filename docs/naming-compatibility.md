# Package and configuration compatibility

Use `agent-data-mcp` for new Python installations, `agent_data_mcp` for imports, and `botmux-plugin-data-mcp` for the plugin package. The Botmux plugin ID remains `data-mcp`. Existing sessions and explicit plugin/service paths retain their meaning.

| Previous name | Current name |
| --- | --- |
| `ksher-agent-data-mcp` | `agent-data-mcp` |
| `ksher_agent_data_mcp` | `agent_data_mcp` |
| `ksher-agent-data-api` | `agent-data-api` |
| `ksher-agent-data-amber-api` | `agent-data-amber-api` |
| `KSHER_AGENT_DATA_MCP_ENV_FILE` | `DATA_MCP_ENV_FILE` |
| `KSHER_AGENT_DATA_MCP_RUNTIME_HOME` | `DATA_MCP_RUNTIME_HOME` |
| `KSHER_AGENT_DATA_MCP_ENABLE_STANDALONE_STDIO` | `DATA_MCP_ENABLE_STANDALONE_STDIO` |
| `com.ksher.agentdatamcp.GatewayApplication` | `org.datamcp.gateway.GatewayApplication` |
| `ksher.data-mcp.*` | `data-mcp.gateway.*` |
| `@ksher/plugin-data-mcp` | `botmux-plugin-data-mcp` |

The old Python import and console paths are included as compatibility aliases. Use `tools/build_release_wheel.sh` to build the new wheel and old-name dependency wheel together. Install in a fresh runtime environment to avoid file ownership conflicts with an already installed old distribution. For local plugin archives, `npm run pack:compat -- <output-directory>` builds a previous-name archive with the same plugin ID and payload. This does not publish either package.

Existing service configuration keys are accepted. When both old and new values are supplied they must agree. The service runner sends both file selectors so an old service may run during rollout. Explicit paths take precedence; existing `~/.config/ksher-agent-data-mcp` and `~/.cache/ksher-agent-data-mcp` roots are reused when their corresponding neutral root does not exist. If both roots exist, set explicit paths before switching to keep the intended deployment. The old executable in a configured runtime is accepted when the neutral executable is absent.

Build and validate the new runtime and plugin together. Keep the previous runtime, plugin bundle and private configuration for rollback until acceptance. The Java gateway's previous launcher and property keys continue to work; the Maven artifact is now `org.datamcp:agent-data-mcp-gateway`.
