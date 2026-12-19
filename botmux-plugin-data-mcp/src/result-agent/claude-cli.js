import { protocolEventTag, safeClaudeProtocolAudit } from './claude-protocol-audit.js';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { claudeSandbox } from './claude-sandbox.js';

const BUILTIN_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep'];

export function claudeLaunch({ binary, env, root, inputPath, readonlyRoots, port, model, instructions, taskId, hostTool, maxTokens, maxAttempts, contextLimitTokens }) {
  // A machine policy may add hooks, credentials or tools. Do not silently
  // override it or claim this task-private profile enforces those requirements.
  if (['/etc/claude-code/managed-settings.json', '/Library/Application Support/ClaudeCode/managed-settings.json'].some(existsSync)) {
    throw new Error('result_agent_claude_managed_policy_unsupported');
  }
  const base = `http://127.0.0.1:${port}`;
  const mcp = hostTool ? { mcpServers: { protected: { type: 'http', url: `${base}/mcp`, headers: { Authorization: `Bearer ${env.RESULT_TASK_KEY}` } } } } : { mcpServers: {} };
  const args = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--model', model, '--session-id', taskId, '--system-prompt', instructions,
    '--tools', BUILTIN_TOOLS.join(','), '--permission-mode', 'bypassPermissions',
    '--setting-sources', '', '--strict-mcp-config', '--mcp-config', JSON.stringify(mcp),
    '--no-session-persistence', '--disable-slash-commands', '--settings', '{"disableAllHooks":true}'];
  const isolated = { ...env, CLAUDE_CONFIG_DIR: `${root}/home/.claude`,
    CLAUDE_CODE_TMPDIR: env.TMPDIR,
    ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: env.RESULT_TASK_KEY,
    ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_MAX_RETRIES: String(Math.max(0, (maxAttempts ?? 1) - 1)),
    ...(Number.isSafeInteger(contextLimitTokens) && contextLimitTokens > 0 ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextLimitTokens) } : {}),
    ...(maxTokens ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens) } : {}),
  };
  return claudeSandbox({ binary, args, env: isolated, root, inputPath, readonlyRoots, port });
}

/** Only protocol/lifecycle handling differs; input, analysis instructions,
 * immutable output snapshots and delivery remain in the shared native task. */
export function attachClaudeProtocol(child, { model, taskId, cwd, timing, audit, fail, complete, inferenceFailure, executionSources, maxBytes, countBytes }) {
  let initialized = false, terminal = false;
  const tools = new Map(), unknownTools = new Set();
  const lines = createInterface({ input: child.stdout });
  child.stdout.on('data', countBytes);
  const eventSequence = [];
  const reject = (reason, tool) => {
    Object.assign(audit, safeClaudeProtocolAudit({ protocolRejectReason: reason,
      protocolRejectTool: tool, protocolEventSequence: eventSequence }));
    fail(new Error('result_agent_claude_protocol_invalid'));
  };
  const warn = (reason, tool) => {
    const count = (audit.protocolRejectCount || 0) + 1;
    Object.assign(audit, safeClaudeProtocolAudit({ protocolRejectReason: reason,
      protocolRejectTool: tool, protocolEventSequence: eventSequence, protocolRejectCount: count,
      protocolNonJsonLineCount: (audit.protocolNonJsonLineCount || 0) + (reason === 'json_parse_failed' ? 1 : 0) }));
  };
  lines.on('line', line => {
    if (terminal) return;
    let reason = 'event_processing_failed', rejectedTool;
    const invalid = (code, tool) => { reason = code; rejectedTool = tool; throw new Error(); };
    try {
      if (Buffer.byteLength(line) > maxBytes) invalid('line_too_long');
      reason = 'json_parse_failed';
      let event;
      try { event = JSON.parse(line); } catch { warn('json_parse_failed'); return; }
      reason = 'event_processing_failed';
      eventSequence.push(protocolEventTag(event));
      if (eventSequence.length > 20) eventSequence.shift();
      if (event.type === 'system' && event.subtype === 'init') {
        if (initialized) invalid('init_duplicate');
        if (event.session_id !== taskId) invalid('init_session_mismatch');
        if (event.model !== model) invalid('init_model_mismatch');
        if (!Array.isArray(event.tools)) invalid('init_tools_invalid');
        for (const tool of event.tools) {
          if (!BUILTIN_TOOLS.includes(tool) && tool !== 'mcp__protected__lark_cli') warn('init_tool_not_allowed', tool);
        }
        initialized = true; timing.startTurn();
      }
      if (event.type === 'control_request') {
        child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: event.request_id,
          error: 'interactive_request_unavailable' } }) + '\n');
      }
      if (event.type === 'assistant') {
        if (!initialized) invalid('assistant_before_init');
        if (event.session_id !== taskId) invalid('assistant_session_mismatch');
        for (const block of event.message?.content ?? []) if (block.type === 'tool_use') {
          if (!BUILTIN_TOOLS.includes(block.name) && block.name !== 'mcp__protected__lark_cli') {
            warn('tool_not_allowed', block.name); unknownTools.add(block.id); continue;
          }
          const type = block.name === 'Bash' ? 'commandExecution' : ['Write', 'Edit'].includes(block.name) ? 'fileChange' : 'mcpToolCall';
          const item = { id: block.id, type, toolName: block.name, command: block.input?.command, filePath: block.input?.file_path, cwd };
          tools.set(block.id, item); timing.item('item/started', item);
          if (type === 'commandExecution') executionSources?.start(block.id, item.command);
          if (type === 'fileChange') executionSources?.fileChange(block.id, 'start', [item.filePath]);
          if (block.name === 'Read' && /\.(png|jpg|jpeg|gif|webp)$/i.test(block.input?.file_path ?? '')) timing.imageToolRequested(block.id);
        }
      }
      if (event.type === 'user' && event.message?.role === 'user') {
        for (const block of event.message.content ?? []) if (block.type === 'tool_result') {
          if (unknownTools.delete(block.tool_use_id)) {
            if (event.session_id !== taskId) invalid('tool_result_session_mismatch');
            if (block.is_error !== true) executionSources?.markUntrustedExecution();
            continue;
          }
          const item = tools.get(block.tool_use_id);
          if (item) {
            if (event.session_id !== taskId) invalid('tool_result_session_mismatch');
            let failureOutput;
            if (item.type === 'commandExecution') {
              // Generic tool-result prose may contain timing/exit metadata.
              // Only the CLI's structured stdout field grants numeric evidence.
              const output = typeof event.tool_use_result?.stdout === 'string' ? event.tool_use_result.stdout : undefined;
              const stderr = event.tool_use_result?.stderr;
              let exitCode = event.tool_use_result?.exit_code, diagnosticOutput;
              if (block.is_error) {
                // Failure prose is private diagnostic output, never numeric evidence.
                const text = typeof event.tool_use_result === 'string' ? event.tool_use_result
                  : typeof block.content === 'string' ? block.content
                  : Array.isArray(block.content) ? block.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : undefined;
                diagnosticOutput = text;
                failureOutput = { stderr, diagnosticOutput };
                const code = /^(?:Error: )?Exit code:?[ \t]+(-?[0-9]+)[ \t]*(?=\r?\n|$)/u.exec(text ?? '');
                if (!Number.isSafeInteger(exitCode) && code && Number.isSafeInteger(Number(code[1]))) exitCode = Number(code[1]);
              }
              executionSources?.complete(block.tool_use_id, { success: !block.is_error, output, outputComplete: output !== undefined, stderr, exitCode, diagnosticOutput });
            }
            if (item.type === 'fileChange') executionSources?.fileChange(block.tool_use_id, 'complete', [item.filePath]);
            timing.item('item/completed', { ...item, status: block.is_error ? 'failed' : 'completed' }, failureOutput); tools.delete(block.tool_use_id);
          }
        }
      }
      if (event.type === 'result') {
        if (!initialized) invalid('result_before_init');
        if (event.session_id !== taskId) invalid('result_session_mismatch');
        if (event.is_error || event.subtype !== 'success') {
          terminal = true; timing.endTurn(); fail(new Error(inferenceFailure?.() ?? 'result_agent_claude_inference_failed')); return;
        }
        if (typeof event.result !== 'string') invalid('result_not_string');
        if (unknownTools.size) executionSources?.markUntrustedExecution();
        terminal = true; timing.endTurn();
        const usage = event.usage;
        if (Number.isSafeInteger(usage?.input_tokens) && usage.input_tokens >= 0) audit.promptTokens = usage.input_tokens;
        if (Number.isSafeInteger(usage?.output_tokens) && usage.output_tokens >= 0) audit.completionTokens = usage.output_tokens;
        if (Number.isSafeInteger(usage?.cache_read_input_tokens) && usage.cache_read_input_tokens >= 0) audit.cachedPromptTokens = usage.cache_read_input_tokens;
        complete(event.result);
      }
    } catch { terminal = true; reject(reason, rejectedTool); }
  });
  return {
    begin(text) { child.stdin.write(JSON.stringify({ type: 'user', session_id: taskId, message: { role: 'user', content: text } }) + '\n'); },
  };
}

export async function handleClaudeMcp(message, { definition, hostTools, taskId }) {
  const result = value => ({ jsonrpc: '2.0', id: message.id, result: value });
  if (message.jsonrpc !== '2.0' || !definition) throw new Error('result_agent_claude_mcp_invalid');
  if (message.method === 'initialize') return result({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'protected-result-tools', version: '1' } });
  if (message.id === undefined && message.method === 'notifications/initialized') return null;
  if (message.method === 'tools/list') return result({ tools: [{ name: definition.name, description: definition.description, inputSchema: definition.inputSchema }] });
  if (message.method === 'ping') return result({});
  if (message.method !== 'tools/call' || message.params?.name !== 'lark_cli' || !['number', 'string'].includes(typeof message.id)) throw new Error('result_agent_claude_mcp_invalid');
  const answer = await hostTools.handle({ threadId: taskId, turnId: taskId, tool: 'lark_cli', callId: `claude-mcp-${message.id}`, arguments: message.params.arguments });
  return result({ isError: !answer.success, content: answer.contentItems.map(item => ({ type: 'text', text: item.text })) });
}
