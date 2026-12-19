import { spawn } from 'node:child_process';
import { join } from 'node:path';

// fcntl.flock is available in the existing Python runtime on macOS and Linux.
// A pipe is the lease: caller death closes stdin, and the helper exits/unlocks.
const LOCK_HELPER = String.raw`
import errno, fcntl, json, os, select, stat, sys, time
try:
    cfg = json.loads(sys.stdin.readline())
    root, limit, deadline = cfg['root'], cfg['limit'], cfg['deadline'] / 1000
    os.makedirs(root, mode=0o700, exist_ok=True)
    directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    info = os.fstat(directory)
    if info.st_uid != os.getuid() or info.st_mode & 0o077: raise ValueError('directory')
    acquired = None
    while acquired is None:
        for index in range(limit):
            if time.time() >= deadline:
                print('timeout', flush=True); sys.exit(0)
            name = 'slot-' + str(index)
            try:
                fd = os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
            except FileExistsError:
                fd = os.open(name, os.O_RDWR | os.O_NOFOLLOW, dir_fd=directory)
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid() or info.st_mode & 0o077:
                os.close(fd); raise ValueError('slot')
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = fd; break
            except BlockingIOError:
                os.close(fd)
        if acquired is None:
            readable, _, _ = select.select([sys.stdin], [], [], min(0.05, max(0, deadline - time.time())))
            if readable and not sys.stdin.read(1): sys.exit(0)
    print('ready', flush=True)
    sys.stdin.read()
except Exception:
    print('fault', flush=True)
`;

/** Soft, host-local admission only. No model text, identity or data reaches the
 * lock helper. Disabled means no filesystem, subprocess or audit changes. */
export async function acquireModelSlot({ runtimeConfig, pluginHome, deadlineMs, signal, audit }) {
  const raw = runtimeConfig.value('DATA_MCP_RESULT_MODEL_MAX_CONCURRENCY');
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
  const started = Date.now();
  let faultRecorded = false;
  const wait = () => { audit.queueWaitMs = (audit.queueWaitMs || 0) + Math.max(0, Date.now() - started); };
  const fault = () => { if (!faultRecorded) { faultRecorded = true; audit.queueBypassCount = (audit.queueBypassCount || 0) + 1; } };
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || typeof pluginHome !== 'string' || !Number.isFinite(deadlineMs)) {
    wait(); fault(); return undefined;
  }
  if (signal?.aborted) throw new Error('result_agent_cli_stopped');
  if (Date.now() >= deadlineMs) throw new Error('result_agent_timeout');
  return await new Promise((resolve, reject) => {
    let child, timer, settled = false, released = false, output = '';
    const release = () => { if (released) return; released = true; child?.stdin.end(); };
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer); wait();
      if (error) { release(); reject(error); }
      else resolve(value);
    };
    const abort = () => { release(); finish(new Error('result_agent_cli_stopped')); };
    const unavailable = () => { if (!released) fault(); release(); finish(undefined, undefined); };
    try {
      child = spawn(runtimeConfig.value('DATA_MCP_RESULT_CLI_PYTHON') || 'python3', ['-E', '-s', '-B', '-c', LOCK_HELPER],
        { stdio: ['pipe', 'pipe', 'ignore'] });
      child.stdin.on('error', unavailable);
      child.on('error', unavailable);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (settled) return;
        output += chunk;
        if (output.length > 128) { unavailable(); return; }
        if (!output.includes('\n')) return;
        if (output.trim() === 'ready') finish(undefined, { release });
        else if (output.trim() === 'timeout') finish(new Error('result_agent_timeout'));
        else unavailable();
      });
      child.on('close', () => {
        signal?.removeEventListener('abort', abort);
        if (!released) unavailable();
      });
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => finish(new Error('result_agent_timeout')), Math.max(1, deadlineMs - Date.now()));
      child.stdin.write(JSON.stringify({ root: join(pluginHome, 'model-concurrency'), limit, deadline: deadlineMs }) + '\n');
      if (signal?.aborted) abort();
    } catch { unavailable(); }
  });
}
