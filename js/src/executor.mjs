import { capturePipe } from './capture.mjs';
import { monitorRecord } from './monitor-record.mjs';
/**
 * Execute commands using the runtime's Node-compatible child_process API.
 */

import { constants } from 'node:os';

/** Default delay before a SIGTERM is escalated to SIGKILL. */
export const DEFAULT_KILL_AFTER_MS = 5000;

/**
 * Default bound for the pipes to close once the wrapper shell has exited. A
 * backgrounded grandchild (Claude Bash tasks, MCP servers) can hold stdout
 * open for hours after the CLI itself is gone (hive-mind#3015).
 */
export const DEFAULT_PIPE_DRAIN_MS = 5000;

/**
 * Normalize a child exit into the shell convention: a signal becomes
 * 128 + its number, and 128 + N names the signal a pipeline reported
 * (hive-mind `normalizeCodexExit`).
 * @param {Object} exit - Raw exit
 * @param {number|null} [exit.code] - Exit code reported by the runtime
 * @param {string|null} [exit.signal] - Signal name reported by the runtime
 * @returns {{exitCode: number, signal: string|null}} Normalized exit
 */
export function normalizeExit({ code = null, signal = null } = {}) {
  const signalNumber = signal ? constants.signals[signal] : undefined;
  const exitCode = signalNumber
    ? 128 + signalNumber
    : Number.isInteger(code)
      ? code
      : 1;
  return { exitCode, signal: signal || signalFromExitCode(exitCode) };
}

/**
 * Name the signal behind an exit code of 128 + N.
 * @param {number} exitCode - Exit code
 * @returns {string|null} Signal name such as SIGKILL
 */
export function signalFromExitCode(exitCode) {
  if (!Number.isInteger(exitCode) || exitCode <= 128) {
    return null;
  }
  const entry = Object.entries(constants.signals).find(
    ([, number]) => exitCode === 128 + number
  );
  return entry?.[0] || null;
}

/**
 * True while any process in the group led by `pid` is alive. Signal 0 only
 * checks existence; EPERM means the group exists but belongs to someone else.
 * @param {number} pid - Process group leader
 * @param {Function} [kill] - Injectable for tests
 * @returns {boolean} Whether the group is alive
 */
export function isProcessGroupAlive(pid, kill = process.kill.bind(process)) {
  if (!pid || process.platform === 'win32') {
    return false;
  }
  try {
    kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Execute a command and return the result
 * @param {string} command - Command to execute
 * @param {Object} [options] - Execution options
 * @param {boolean} [options.dryRun] - If true, just return the command without executing
 * @param {boolean} [options.attached] - If true, stream output to console
 * @param {Function} [options.onStdout] - Callback for stdout chunks
 * @param {Function} [options.onStderr] - Callback for stderr chunks
 * @param {Function} [options.onExit] - Callback for exit code
 * @returns {Promise<{exitCode: number, signal: string|null, stdout: string, stderr: string}>} Execution result
 */
export async function executeCommand(command, options = {}) {
  const {
    dryRun = false,
    attached = true,
    onStdout,
    onStderr,
    onExit,
    env,
  } = options;

  if (dryRun) {
    console.log('Dry run - command that would be executed:');
    console.log(command);
    return { exitCode: 0, signal: null, stdout: '', stderr: '', command };
  }

  const handle = await startCommand(command, {
    capture: options.capture,
    attached,
    onStdout,
    onStderr,
    env,
  });
  const exitCode = await handle.waitForExit();
  const { stdout, stderr, signal, capture } = handle.getOutput();

  if (onExit) {
    onExit(exitCode);
  }

  return { exitCode, signal, stdout, stderr, command, capture };
}

// A descendant can redirect both pipes and survive the wrapper.
async function closeDescendants(pid, signalGroup) {
  if (process.platform === 'win32' || !isProcessGroupAlive(pid)) {
    return;
  }
  signalGroup('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 250));
  if (isProcessGroupAlive(pid)) {
    signalGroup('SIGKILL');
  }
}

function readPipes(child, monitor, options, attached) {
  const { onStdout, onStderr } = options;
  const stdout = capturePipe(
    'stdout',
    options.capture,
    onStdout,
    attached && process.stdout,
    monitor
  );
  const stderr = capturePipe(
    'stderr',
    options.capture,
    onStderr,
    attached && process.stderr
  );
  const readers = Promise.all([
    stdout.read(child.stdout),
    stderr.read(child.stderr),
  ]);
  const capture = { stdout: stdout.stats, stderr: stderr.stats };

  return { stdout, stderr, capture, readers };
}

/**
 * Start a command execution without waiting for completion
 * @param {string} command - Command to execute
 * @param {Object} [options] - Execution options
 * @param {boolean} [options.attached] - If true, stream output to console
 * @param {boolean} [options.pipeStdin] - If true, open the child's stdin as a
 *   writable pipe (used by the per-command approval relay to send the prompt
 *   and permission responses as NDJSON frames)
 * @param {number} [options.pipeDrainMs] - After the wrapper shell exits, wait
 *   this long for the pipes to close, then kill what is left of the process
 *   group and resolve (default {@link DEFAULT_PIPE_DRAIN_MS})
 * @param {Object} [options.env] - Environment of the child (default: inherit
 *   the parent's). Secrets belong here, not in the command string (issue #60)
 * @returns {Promise<Object>} Process handle with methods to interact with the process
 */
export async function startCommand(command, options = {}) {
  const {
    attached = true,
    pipeStdin = false,
    inheritStdio = false,
    pipeDrainMs = DEFAULT_PIPE_DRAIN_MS,
    env,
  } = options;
  const { spawn } = await import('node:child_process');

  let exitCode = null;
  let signal = null;
  let hasExited = false;
  let resolveExit;
  let drainTimer = null;
  const killTimers = new Set();

  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const pipes = [pipeStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'];
  const child = spawn('bash', ['-c', command], {
    detached: process.platform !== 'win32',
    stdio: inheritStdio ? 'inherit' : pipes,
    ...(env ? { env } : {}),
  });

  const monitor = monitorRecord(options.monitorTool, child.pid, true);
  // A write after the tool exited fails with EPIPE; it must not crash the host.
  child.stdin?.on('error', () => {});

  const { stdout, stderr, capture, readers } = readPipes(
    child,
    monitor,
    options,
    attached
  );
  const finish = (exit) => {
    if (hasExited) {
      return;
    }
    ({ exitCode, signal } = normalizeExit(exit));
    capture.childExitCode = exitCode;
    hasExited = true;
    clearTimeout(drainTimer);
    resolveExit(exitCode);
  };

  const signalGroup = (name) => {
    try {
      if (process.platform !== 'win32') {
        process.kill(-child.pid, name);
      } else {
        child.kill(name);
      }
    } catch (error) {
      // ESRCH: the group is gone. EPERM: macOS refuses to signal a group
      // whose remaining members are zombies or reparented to launchd. Neither
      // can be fixed by the caller, and a throw from the drain or kill timer
      // would crash the host process.
      if (error.code !== 'ESRCH' && error.code !== 'EPERM') {
        throw error;
      }
    }
  };

  child.on('error', (error) => {
    if (!hasExited) {
      stderr.append(Buffer.from(error.code ?? 'spawn failed'));
      if (attached) {
        process.stderr.write(error.code ?? 'spawn failed');
      }
      finish({ code: 1 });
    }
  });

  // The wrapper exited; a grandchild may still hold the pipes open. Bound the
  // wait, then stop the rest of the group so the caller is never stuck.
  child.on('exit', (code, exitSignal) => {
    monitor?.exit(code, exitSignal);
    if (hasExited || !(pipeDrainMs >= 0) || !Number.isFinite(pipeDrainMs)) {
      return;
    }
    drainTimer = setTimeout(() => {
      if (isProcessGroupAlive(child.pid)) {
        signalGroup('SIGKILL');
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish({ code, signal: exitSignal });
    }, pipeDrainMs);
    drainTimer.unref?.();
  });

  child.on('close', async (code, exitSignal) => {
    await readers;
    monitor?.close();
    if (!hasExited) {
      await closeDescendants(child.pid, signalGroup);
    }
    for (const timer of killTimers) {
      clearTimeout(timer);
    }
    finish({ code, signal: exitSignal });
  });

  return {
    command,
    waitForExit: () => exitPromise,
    getOutput: () => ({
      stdout: stdout.tail(),
      stderr: stderr.tail(),
      capture,
      exitCode,
      signal,
      hasExited,
    }),
    process: child,
    /**
     * Signal the whole process group, then escalate to SIGKILL. The group is
     * checked instead of the wrapper shell: the CLI and its background tasks
     * can outlive `bash -c` (hive-mind#3015).
     * @param {string} [name] - Signal to send first
     * @param {Object} [terminateOptions] - Options
     * @param {number|null} [terminateOptions.killAfterMs] - Delay before
     *   SIGKILL; null disables the escalation
     * @returns {boolean} True when a signal was sent
     */
    terminate: (
      name = 'SIGTERM',
      { killAfterMs = DEFAULT_KILL_AFTER_MS } = {}
    ) => {
      const alive =
        process.platform === 'win32'
          ? child.exitCode === null && child.signalCode === null
          : isProcessGroupAlive(child.pid);
      if (!alive) {
        return false;
      }
      signalGroup(name);
      if (name !== 'SIGKILL' && Number.isFinite(killAfterMs)) {
        const timer = setTimeout(() => {
          killTimers.delete(timer);
          if (
            process.platform === 'win32'
              ? child.exitCode === null
              : isProcessGroupAlive(child.pid)
          ) {
            signalGroup('SIGKILL');
          }
        }, killAfterMs);
        timer.unref?.();
        killTimers.add(timer);
      }
      return true;
    },
    /**
     * Write a chunk to the child's stdin (no-op if stdin is not piped/open).
     * @param {string} data - Data to write
     * @returns {boolean} True when the write was attempted
     */
    writeStdin: (data) => {
      if (child.stdin && child.stdin.writable) {
        child.stdin.write(data);
        return true;
      }
      return false;
    },
    /**
     * Close the child's stdin (signals end-of-input).
     */
    endStdin: () => {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    },
  };
}

/**
 * Execute a command in the background (detached)
 * @param {string} command - Command to execute
 * @param {Object} [options] - Options
 * @param {Object} [options.env] - Environment of the child (default: inherit)
 * @returns {Promise<{pid: number|null}>} Process information
 */
export async function executeDetached(command, options = {}) {
  const { env } = options;
  const { spawn } = await import('node:child_process');

  return new Promise((resolve, reject) => {
    try {
      const child = spawn('bash', ['-c', command], {
        detached: true,
        stdio: 'ignore',
        ...(env ? { env } : {}),
      });

      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve({ pid: child.pid });
      });
    } catch (error) {
      reject(error);
    }
  });
}

/** Signals the run-scoped shutdown handler listens for. */
const SHUTDOWN_SIGNALS = ['SIGINT', 'SIGTERM'];

/** Cleanups of the runs currently guarded by {@link setupSignalHandler}. */
const signalCleanups = new Set();
let removeSharedSignalListeners = null;

/**
 * Exit code for a process stopped by `signal` (shell convention 128 + N).
 * @param {string} signal - Signal name
 * @returns {number} Exit code
 */
export function signalExitCode(signal) {
  return 128 + (constants.signals[signal] ?? 0);
}

/**
 * Run every registered cleanup once a shutdown signal arrives, then hand the
 * signal back to the host: when the host has its own listener for it, the
 * host decides what happens next; otherwise the signal is re-raised with its
 * default disposition so the process dies *by that signal* (exit status
 * 128 + N), never with a misleading exit code 0 (issue #59).
 * @param {string} signal - Signal name
 * @param {Object} runtime - Runtime hooks (injectable for tests)
 * @returns {Promise<void>}
 */
async function handleShutdownSignal(signal, runtime) {
  const cleanups = [...signalCleanups];
  removeSharedSignalListeners?.();
  removeSharedSignalListeners = null;
  signalCleanups.clear();
  runtime.log(`\nReceived ${signal}, stopping the agent...`);
  await Promise.all(
    cleanups.map(async (cleanupFn) => {
      try {
        await cleanupFn();
      } catch (error) {
        runtime.error('Error during cleanup:', error.message);
      }
    })
  );
  if (runtime.listenerCount(signal) > 0) {
    // The host owns shutdown (graceful drain, its own exit code).
    return;
  }
  runtime.reraise(signal);
}

/**
 * Default runtime hooks for the Node-compatible signal handler.
 * @returns {Object} Runtime hooks
 */
function nodeSignalRuntime() {
  return {
    on: (signal, handler) => process.on(signal, handler),
    off: (signal, handler) => process.off(signal, handler),
    listenerCount: (signal) => process.listenerCount(signal),
    log: (...args) => console.error(...args),
    error: (...args) => console.error(...args),
    reraise: (signal) => {
      try {
        process.kill(process.pid, signal);
      } catch {
        process.exit(signalExitCode(signal));
      }
      // Runtimes that cannot deliver the signal to themselves still exit
      // with the shell convention instead of 0.
      setTimeout(() => process.exit(signalExitCode(signal)), 1000).unref?.();
    },
  };
}

/**
 * Stop a run when the host process receives SIGINT or SIGTERM.
 *
 * Every concurrent run shares one listener per signal (no
 * `MaxListenersExceededWarning` with many runs). On a signal, all registered
 * cleanups run, then the signal goes back to the host: if the host listens for
 * it, nothing else happens; otherwise it is re-raised so the process ends with
 * 128 + N. Library hosts that own shutdown pass `handleSignals: false` to
 * `agent()` (or `signalHandlers: false` to `start()`) and call `stop()`.
 * @param {Function} cleanupFn - Function to call on the signal
 * @param {Object} [runtime] - Runtime hooks (injectable for tests)
 * @returns {Function} Function to remove the handler
 */
export function setupSignalHandler(cleanupFn, runtime) {
  const isDeno = typeof Deno !== 'undefined';
  const isNode =
    typeof process !== 'undefined' && process.versions && process.versions.node;

  if (!runtime && isDeno) {
    const handler = async () => {
      try {
        await cleanupFn();
      } catch (error) {
        console.error('Error during cleanup:', error.message);
      }
      Deno.exit(signalExitCode('SIGINT'));
    };
    Deno.addSignalListener('SIGINT', handler);
    return () => {
      try {
        Deno.removeSignalListener('SIGINT', handler);
      } catch {
        // Signal listener may already be removed
      }
    };
  }

  if (!runtime && !isNode) {
    // Return no-op for other runtimes
    return () => {};
  }

  const hooks = runtime ?? nodeSignalRuntime();
  signalCleanups.add(cleanupFn);
  if (!removeSharedSignalListeners) {
    const listeners = SHUTDOWN_SIGNALS.map((signal) => {
      const listener = () => {
        handleShutdownSignal(signal, hooks);
      };
      hooks.on(signal, listener);
      return [signal, listener];
    });
    removeSharedSignalListeners = () => {
      for (const [signal, listener] of listeners) {
        hooks.off(signal, listener);
      }
    };
  }

  return () => {
    signalCleanups.delete(cleanupFn);
    if (signalCleanups.size === 0) {
      removeSharedSignalListeners?.();
      removeSharedSignalListeners = null;
    }
  };
}
