import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const LEGACY_PREFIX = 'KSHER_AGENT_DATA_MCP_';
const LEGACY_SERVICE_NAME = 'ksher-agent-data-mcp';
export const ENV_FILE = 'DATA_MCP_ENV_FILE';
export const LEGACY_ENV_FILE = `${LEGACY_PREFIX}ENV_FILE`;
export const RUNTIME_HOME = 'DATA_MCP_RUNTIME_HOME';

export function compatibleEnv(name, env = process.env) {
  const legacyName = LEGACY_PREFIX + name.slice('DATA_MCP_'.length);
  const current = env[name];
  const legacy = env[legacyName];
  if (current !== undefined && legacy !== undefined && current !== legacy) {
    throw new Error(`Conflicting Data MCP settings: ${name} and its legacy alias`);
  }
  return current ?? legacy;
}

export function compatibleHomePath(area, ...parts) {
  const canonical = join(homedir(), area, 'agent-data-mcp');
  const legacy = join(homedir(), area, LEGACY_SERVICE_NAME);
  return join(existsSync(legacy) && !existsSync(canonical) ? legacy : canonical, ...parts);
}

export function resolveEnvFile(env = process.env) {
  return compatibleEnv(ENV_FILE, env) || compatibleHomePath('.config', 'env');
}

export function defaultSocketPath() {
  return compatibleHomePath('.cache', 'run', 'api.sock');
}

export function runtimeApiExecutable(runtimeHome) {
  const canonical = join(runtimeHome, '.venv', 'bin', 'agent-data-api');
  const legacy = join(runtimeHome, '.venv', 'bin', 'ksher-agent-data-api');
  return !existsSync(canonical) && existsSync(legacy) ? legacy : canonical;
}
