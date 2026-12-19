import { HELPER_FUNCTIONS } from './analysis-helper-usage.js';

const MAX_EVENTS = 1024;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_TOKENS = 100_000_000;
const TOOLS = new Set(['model', 'read_file', 'execute_script', 'change_file', 'view_image', 'other_tool', 'import_helper', 'helper_function']);
const STATUSES = new Set(['completed', 'failed', 'incomplete', 'skipped']);
const nonnegative = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;

const ERROR_TYPES = new Set([
  'AssertionError', 'AttributeError', 'FileExistsError', 'FileNotFoundError', 'ImportError', 'IndexError',
  'IndentationError', 'InvalidOperation', 'IsADirectoryError', 'JSONDecodeError', 'KeyError', 'MemoryError',
  'ModuleNotFoundError', 'NameError', 'NotADirectoryError', 'NotImplementedError', 'OSError', 'OverflowError',
  'PermissionError', 'RecursionError', 'RuntimeError', 'SyntaxError', 'TabError', 'TimeoutError', 'TypeError',
  'UnboundLocalError', 'UnicodeDecodeError', 'UnicodeEncodeError', 'ValueError', 'ZeroDivisionError',
]);
const QUALIFIED_TYPES = new Map([
  ['decimal.InvalidOperation', 'InvalidOperation'],
  ['json.decoder.JSONDecodeError', 'JSONDecodeError'],
]);
const SYNTAX_TYPES = new Set(['SyntaxError', 'IndentationError', 'TabError']);
const UNKNOWN_ERROR = 'unknown';

function scriptErrorType(output) {
  if (typeof output !== 'string') return UNKNOWN_ERROR;
  // Inspect a bounded tail of a failed command in memory. Only a fixed type
  // with Python traceback/compile context may leave this function.
  const tail = output.slice(-8192).trimEnd();
  const terminal = /(?:^|\n)([A-Za-z_][\w.]{0,79})(?::[^\r\n]*)?$/u.exec(tail);
  if (!terminal) return UNKNOWN_ERROR;
  const name = QUALIFIED_TYPES.get(terminal[1]) ?? terminal[1];
  if (!ERROR_TYPES.has(name)) return UNKNOWN_ERROR;
  const preceding = tail.slice(0, terminal.index);
  const traceback = /(?:^|\n)Traceback \(most recent call last\):\r?\n/u;
  const segments = preceding.split(traceback);
  if (segments.length === 1 && !SYNTAX_TYPES.has(name)) return UNKNOWN_ERROR;
  return /^  File "[^"\r\n]+", line \d+(?:, in [^\r\n]+)?\r?$/mu.test(segments.at(-1))
    ? name : UNKNOWN_ERROR;
}

export function safeEvaluationTrace(trace) {
  if (!Array.isArray(trace?.events)) return null;
  const events = [];
  for (const event of trace.events.slice(0, MAX_EVENTS)) {
    if (!TOOLS.has(event?.tool) || !STATUSES.has(event.status)
      || (event.round !== null && (!nonnegative(event.round, MAX_EVENTS) || event.round === 0))
      || (event.elapsedMs !== null && !nonnegative(event.elapsedMs, MAX_DURATION_MS))
      || (event.tool === 'helper_function' && !HELPER_FUNCTIONS.includes(event.function))) continue;
    events.push({ round: event.round, tool: event.tool, status: event.status, elapsedMs: event.elapsedMs,
      ...(event.tool === 'model' && typeof event.prefixPreserved === 'boolean' ? { prefixPreserved: event.prefixPreserved } : {}),
      ...(event.tool === 'model' && nonnegative(event.promptTokens, MAX_TOKENS) && nonnegative(event.cachedTokens, event.promptTokens)
        ? { promptTokens: event.promptTokens, cachedTokens: event.cachedTokens } : {}),
      ...(event.tool === 'helper_function' ? { function: event.function } : {}),
      ...(event.tool === 'execute_script' ? { retry: event.retry === true,
        ...(event.status === 'failed' ? { errorType: ERROR_TYPES.has(event.errorType) ? event.errorType : UNKNOWN_ERROR } : {})
      } : {}) });
  }
  return { coverage: trace.coverage === 'complete' && events.length === trace.events.length ? 'complete' : 'partial', events };
}

function classify(item) {
  if (['Read', 'Grep', 'Glob'].includes(item.toolName)) return 'read_file';
  if (item.type === 'commandExecution') {
    if (Array.isArray(item.commandActions) && item.commandActions.length && item.commandActions.every(action => ['read', 'search', 'listFiles'].includes(action?.type))) return 'read_file';
    // Native shell commands without parsed actions have no authoritative intent.
    return 'execute_script';
  }
  if (item.type === 'fileChange') return 'change_file';
  if (item.type === 'imageView') return 'view_image';
  return 'other_tool';
}

// Worker-local collector. Raw arguments, commands, paths, IDs and output never
// enter a trace event. Wall times link Python observations to a native tool in
// the same worker; ambiguous associations have a null round.
export function createEvaluationTrace(now = () => Date.now()) {
  const events = [], intervals = [];
  let round = 0, incomplete = false, providers = 0, overlappingRounds = false;
  function reserve(tool, currentRound) {
    if (events.length >= MAX_EVENTS) { incomplete = true; return null; }
    const entry = { round: currentRound, tool, status: 'incomplete', elapsedMs: null, observedAt: now() };
    events.push(entry);
    return entry;
  }
  return {
    beginRound(prefixPreserved) {
      const entry = reserve('model', ++round), started = now();
      if (entry && typeof prefixPreserved === 'boolean') entry.prefixPreserved = prefixPreserved;
      overlappingRounds = providers > 0;
      providers++;
      return (status, cacheUsage) => {
        providers--;
        if (entry && cacheUsage) Object.assign(entry, cacheUsage);
        if (entry) Object.assign(entry, { status: status === true || status === 'completed' ? 'completed'
          : status === false || status === 'failed' ? 'failed' : 'incomplete', elapsedMs: Math.max(0, now() - started) });
      };
    },
    beginTool(item) {
      const entry = reserve(classify(item), overlappingRounds || !round ? null : round);
      if (!entry) return null;
      const started = now();
      if (entry.tool === 'execute_script') intervals.push({ started, entry, ended: null });
      return entry;
    },
    finishTool(observation, item, retry, fallbackDuration, failureOutput) {
      const entry = observation || this.beginTool(item);
      if (!entry) return;
      const ended = now();
      const failed = ['failed', 'declined'].includes(item.status)
        || Number.isInteger(item.exitCode) && item.exitCode !== 0;
      Object.assign(entry, { status: failed ? 'failed' : ['inProgress', 'cancelled', 'interrupted'].includes(item.status) ? 'incomplete' : 'completed',
        elapsedMs: nonnegative(item.durationMs, MAX_DURATION_MS) ? item.durationMs : fallbackDuration });
      if (entry.tool === 'execute_script') {
        entry.retry = retry === true;
        if (failed) {
          const primary = scriptErrorType(failureOutput?.stderr ?? item.aggregatedOutput);
          entry.errorType = primary === UNKNOWN_ERROR ? scriptErrorType(failureOutput?.diagnosticOutput) : primary;
        }
        const interval = intervals.find(candidate => candidate.entry === entry);
        if (interval && observation) interval.ended = ended;
      }
    },
    addHelpers(observation) {
      if (!observation || observation.partial) incomplete = true;
      for (const helper of observation?.events ?? []) {
        const matches = intervals.filter(interval => interval.ended !== null
          && interval.started <= helper.started && interval.ended >= helper.started + helper.elapsedMs);
        const entry = reserve(helper.tool, matches.length === 1 ? matches[0].entry.round : null);
        if (entry) Object.assign(entry, { status: helper.status, elapsedMs: helper.elapsedMs, observedAt: helper.started,
          ...(helper.function ? { function: helper.function } : {}) });
      }
    },
    read(modelRounds) {
      return safeEvaluationTrace({ coverage: !incomplete && providers === 0
        && modelRounds === round && events.every(event => event.status !== 'incomplete' && event.round !== null) ? 'complete' : 'partial',
        events: events.slice().sort((a, b) => a.observedAt - b.observedAt) });
    },
  };
}
