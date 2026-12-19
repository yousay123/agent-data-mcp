import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import { delimiter, join } from 'node:path';

function executable(name, path) {
  for (const candidate of name.includes('/') ? [name] : (path || '/usr/bin:/bin').split(delimiter).map(dir => join(dir, name))) {
    try { accessSync(candidate, constants.X_OK); return realpathSync(candidate); } catch {}
  }
  throw new Error('result_agent_claude_dependency_unavailable');
}

/** Cover the WHOLE CLI, including Read/Edit and every tool descendant. The
 * native Bash sandbox alone does not isolate other built-in tools. The new
 * adapter is deliberately macOS-only; existing Codex platforms are unchanged.
 * There is no fallback to an unsandboxed process. */
export function claudeSandbox({ platform = process.platform, binary, args, env, root, inputPath, readonlyRoots, port }) {
  if (platform !== 'darwin') throw new Error('result_agent_claude_platform_unsupported');
  const cli = executable(binary, env.PATH);
  const q = JSON.stringify;
  const reads = ['/System', '/usr', '/bin', '/sbin', '/Library/Apple', '/Library/Fonts', '/dev',
    '/private/etc/localtime', '/private/var/db/timezone', '/private/var/db/dyld', cli, ...readonlyRoots];
  const profile = ['(version 1)', '(deny default)', '(import "system.sb")', '(allow syscall*)', '(allow mach-bootstrap)',
    '(allow process-exec)', '(allow process-fork)', '(allow signal (target self))', '(allow sysctl-read)', '(allow file-read-metadata)',
    '(allow mach-lookup (global-name "com.apple.system.logger"))',
    ...reads.filter(existsSync).map(path => `(allow file-read* file-map-executable (subpath ${q(realpathSync(path))}))`),
    `(allow file-read* file-write* (subpath ${q(root)}))`,
    `(deny file-write* (literal ${q(inputPath)}))`,
    '(allow file-write-data (literal "/dev/null"))',
    `(allow network-outbound (remote tcp "localhost:${port}"))`,
  ].join('\n');
  return { binary: '/usr/bin/sandbox-exec', args: ['-p', profile, cli, ...args], env };
}
