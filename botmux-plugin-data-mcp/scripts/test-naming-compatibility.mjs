import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { compatibleEnv, defaultSocketPath, resolveEnvFile, runtimeApiExecutable } from '../src/compat-config.js';
import { buildApiChildEnv, resolveApiExecutable } from '../src/service/api-runner.js';

const base = mkdtempSync(join(tmpdir(), 'data-mcp-compat-'));
try {
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  try {
    process.env.HOME = base;
    process.env.USERPROFILE = base;
    assert.equal(homedir(), base);
    for (const [area, parts, resolve] of [
      ['.config', ['env'], () => resolveEnvFile({})],
      ['.cache', ['run', 'api.sock'], defaultSocketPath],
    ]) {
      const legacy = join(base, area, 'ksher-agent-data-mcp');
      const canonical = join(base, area, 'agent-data-mcp');
      assert.equal(resolve(), join(canonical, ...parts), 'no existing root defaults to canonical');
      mkdirSync(legacy, { recursive: true });
      assert.equal(resolve(), join(legacy, ...parts), 'legacy-only root retains existing deployment');
      rmSync(legacy, { recursive: true });
      mkdirSync(canonical, { recursive: true });
      assert.equal(resolve(), join(canonical, ...parts), 'canonical-only root is selected');
      mkdirSync(legacy);
      assert.equal(resolve(), join(canonical, ...parts), 'canonical root takes precedence when both exist');
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  }
  const env = { KSHER_AGENT_DATA_MCP_ENV_FILE: join(base, 'private-env') };
  assert.equal(resolveEnvFile(env), env.KSHER_AGENT_DATA_MCP_ENV_FILE);
  assert.equal(compatibleEnv('DATA_MCP_ENV_FILE', { ...env, DATA_MCP_ENV_FILE: env.KSHER_AGENT_DATA_MCP_ENV_FILE }), env.KSHER_AGENT_DATA_MCP_ENV_FILE);
  assert.throws(() => compatibleEnv('DATA_MCP_ENV_FILE', { ...env, DATA_MCP_ENV_FILE: join(base, 'other') }), /Conflicting Data MCP/);
  const child = buildApiChildEnv({}, env.KSHER_AGENT_DATA_MCP_ENV_FILE, join(base, 'socket'));
  assert.equal(child.DATA_MCP_ENV_FILE, child.KSHER_AGENT_DATA_MCP_ENV_FILE);
  const bin = join(base, '.venv', 'bin');
  mkdirSync(bin, { recursive: true });
  const legacy = join(bin, 'ksher-agent-data-api');
  writeFileSync(legacy, '');
  assert.equal(runtimeApiExecutable(base), legacy);
  assert.equal(resolveApiExecutable({ KSHER_AGENT_DATA_MCP_RUNTIME_HOME: base }), legacy);
  const canonical = join(bin, 'agent-data-api');
  writeFileSync(canonical, '');
  assert.equal(resolveApiExecutable({ DATA_MCP_RUNTIME_HOME: base }), canonical);
} finally {
  rmSync(base, { recursive: true, force: true });
}
console.log('deployment naming compatibility tests passed');
