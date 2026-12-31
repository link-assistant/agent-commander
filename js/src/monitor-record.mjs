// A live, owner-only association. Never persist the native envelope, paths,
// arguments or prompts. Diagnostics must not change the result of a launch.
import { mainTurnFilter } from './completion.mjs';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createJsonRecordScanner } from './streaming/json-records.mjs';

function identity(pid) {
  if (process.platform === 'darwin' || typeof Deno !== 'undefined') {
    const script = fileURLToPath(new URL('./monitor_os.py', import.meta.url));
    const output = execFileSync('python3', ['-I', script, String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return JSON.parse(output);
  }
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return {
    start: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19],
    boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
  };
}

export function emitted(event) {
  return (
    event.thread_id ??
    event.session_id ??
    event.sessionID ??
    event.sessionId ??
    event.conversation_id ??
    event.result?.conversation_id ??
    event.data?.session_id ??
    (event.type === 'session' ? event.id : undefined)
  );
}

const started = new Set([
  'turn/started',
  'turn.started',
  'turn_start',
  'agent_start',
  'message_start',
  'turn',
  'tool',
  'partial',
  'step_start',
]);
const finished = new Set([
  'turn/completed',
  'turn.completed',
  'turn.failed',
  'agent_end',
  'complete',
  'idle',
  'session_idle',
]);

function activity(event, previous, tool) {
  if (event.type === 'session' && event.native?.result?.thread) {
    return event.turnId ? 'active' : 'idle';
  }
  const kind = event.method ?? event.type ?? event.event;
  if (started.has(kind)) {
    return 'active';
  }
  // Completion can precede the next write to stdin. A pending follow-up
  // proves neither an idle client nor a running turn.
  if (event.queued) {
    return 'observed';
  }
  // Normalized result events may be intermediate text or tool output.
  if (
    finished.has(kind) ||
    (kind === 'result' &&
      !event.native &&
      !event.parent_tool_use_id &&
      tool !== 'agent')
  ) {
    return 'idle';
  }
  return previous;
}

function codexIds(native, event) {
  const thread = native.result?.thread ?? native.params?.thread;
  return {
    threadId:
      native.thread_id ??
      native.threadId ??
      thread?.id ??
      native.params?.threadId ??
      event.threadId,
    sessionId:
      native.session_id ??
      thread?.sessionId ??
      native.params?.sessionId ??
      native.sessionId,
  };
}

function turnOf(event, native) {
  return (
    event.turnId ??
    native.turn_id ??
    native.params?.turnId ??
    native.params?.turn?.id ??
    native.result?.turn?.id
  );
}

function identifiers(event, tool, previous) {
  const native = event.native ?? event;
  const { sessionId, threadId } =
    tool === 'codex' ? codexIds(native, event) : { sessionId: emitted(event) };
  const turnId = turnOf(event, native);
  const changed =
    (threadId && threadId !== previous.threadId) ||
    (sessionId && previous.sessionId && sessionId !== previous.sessionId);
  const base = changed ? {} : previous;
  const next = activity(event, base.activity ?? 'observed', tool);
  return {
    sessionId: sessionId ?? base.sessionId,
    threadId: threadId ?? base.threadId,
    turnId: next === 'active' ? (turnId ?? base.turnId) : undefined,
    activity: next,
  };
}

function journal(base, kind, extra = {}) {
  if (!process.env.AGENT_COMMANDER_HISTORY) {
    return;
  }
  try {
    const launcher =
      kind === 'spawn'
        ? { pid: process.pid, ...identity(process.pid) }
        : undefined;
    const script = fileURLToPath(
      new URL('./monitor_timeline.py', import.meta.url)
    );
    execFileSync('python3', ['-I', script, '--publish-launch'], {
      input: JSON.stringify({ ...base, kind, launcher, ...extra }),
      stdio: ['pipe', 'ignore', 'ignore'],
    });
  } catch {
    // Private history is optional and never changes the child result.
  }
}

export function recordSocket(fd, thread) {
  if (!process.env.AGENT_COMMANDER_HISTORY || !Number.isInteger(fd)) {
    return;
  }
  function publish(data) {
    try {
      const script = fileURLToPath(new URL('./monitor.py', import.meta.url));
      const code =
        "import runpy,sys;runpy.run_path(sys.argv[1])['publish_socket']()";
      return execFileSync('python3', ['-I', '-c', code, script], {
        input: JSON.stringify(data),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      // Missing peer evidence must never fail the RPC.
      return undefined;
    }
  }
  const event = publish({
    pid: process.pid,
    fd,
    threadId: thread.id,
    sessionId: thread.sessionId,
  });
  if (event) {
    return () => publish({ ...JSON.parse(event), kind: 'detach' });
  }
}

export function monitorRecord(tool, pid, launched = false) {
  if (!tool || !pid || !['linux', 'darwin'].includes(process.platform)) {
    return;
  }
  let base, dir, path;
  try {
    base = { pid, tool, ...identity(pid) };
    dir = join(process.env.HOME || homedir(), '.agent-commander', 'monitor');
    path = join(dir, `${pid}-${randomUUID()}.json`);
  } catch {
    return;
  }
  if (launched) {
    journal(base, 'spawn');
  }
  let previous = {},
    closed;
  const scanner = createJsonRecordScanner();
  const current = mainTurnFilter();
  function publish(event) {
    if (
      closed ||
      !event ||
      typeof event !== 'object' ||
      !current(event.native ?? event)
    ) {
      return;
    }
    const next = identifiers(event, tool, previous);
    if (
      (!next.sessionId && !next.threadId) ||
      [next.sessionId, next.threadId, next.turnId].some(
        (id) =>
          id !== undefined &&
          (typeof id !== 'string' ||
            !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}$/.test(id))
      ) ||
      Object.keys(next).every((key) => next[key] === previous[key])
    ) {
      return;
    }
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(
        `${path}.tmp`,
        JSON.stringify({ ...base, ...next, schema: 2 }),
        { mode: 0o600, flag: 'wx' }
      );
      renameSync(`${path}.tmp`, path);
      journal(base, 'turn', next);
      previous = next;
    } catch {
      // A read-only home disables this evidence source.
      closed = true;
    }
  }
  return {
    publish,
    exit(exitCode, signal) {
      journal(base, 'exit', { exitCode, signal });
    },
    write(chunk) {
      for (const event of scanner.write(chunk)) {
        if (event.type === 'json') {
          publish(event.value);
        }
      }
    },
    close() {
      closed = true;
      if (previous.threadId || previous.sessionId) {
        try {
          unlinkSync(path);
        } catch {
          // The monitor also verifies boot, PID and creation identity.
        }
      }
    },
  };
}
