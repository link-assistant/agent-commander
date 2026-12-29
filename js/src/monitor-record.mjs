// A live, owner-only association. Never persist the native envelope, paths,
// arguments or prompts. Diagnostics must not change the result of a launch.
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

function eventId(event) {
  return emitted(event) ?? event.result?.thread?.id ?? event.params?.threadId;
}

export function monitorRecord(tool, pid) {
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
  let sessionId, state, closed;
  const scanner = createJsonRecordScanner();
  function publish(event) {
    if (closed || !event || typeof event !== 'object') {
      return;
    }
    const id = eventId(event) ?? sessionId;
    const next = activity(event, id === sessionId ? state : 'observed', tool);
    if (
      typeof id !== 'string' ||
      !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}$/.test(id) ||
      (id === sessionId && next === state)
    ) {
      return;
    }
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(
        `${path}.tmp`,
        JSON.stringify({ ...base, sessionId: id, activity: next }),
        { mode: 0o600, flag: 'wx' }
      );
      renameSync(`${path}.tmp`, path);
      sessionId = id;
      state = next;
    } catch {
      // A read-only home disables this evidence source.
      closed = true;
    }
  }
  return {
    publish,
    write(chunk) {
      for (const event of scanner.write(chunk)) {
        if (event.type === 'json') {
          publish(event.value);
        }
      }
    },
    close() {
      closed = true;
      if (sessionId) {
        try {
          unlinkSync(path);
        } catch {
          // The monitor also verifies boot, PID and creation identity.
        }
      }
    },
  };
}
