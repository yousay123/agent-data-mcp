import { dirname } from 'node:path';
import { defaultSocketPath, ENV_FILE, LEGACY_ENV_FILE, resolveEnvFile } from '../compat-config.js';
import { fileURLToPath } from 'node:url';

const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));

export default {
  mode: 'auto',
  pm2: {
    // Secrets/config come from the dedicated file, never ambient host env.
    envInheritance: 'system',
    script: 'service/api-runner-entry.js',
    cwd: pluginDir,
    env: {
      [ENV_FILE]: resolveEnvFile(),
      [LEGACY_ENV_FILE]: resolveEnvFile(),
      DATA_MCP_HTTP_SOCKET_PATH: process.env.DATA_MCP_HTTP_SOCKET_PATH
        || defaultSocketPath(),
    },
    killTimeoutMs: 10_000,
  },
};
