import { RecordWindow } from './capture.mjs';
/**
 * Close a process that lingers after its final result (hive-mind#1280, #3015).
 *
 * Claude Code can keep running after it wrote its `result` event: an MCP
 * server or a background task holds it open. Hive Mind waits a bounded time
 * (`HIVE_MIND_RESULT_STREAM_CLOSE_MS`) and then stops the process itself. The
 * stop is the caller's own signal, so the run is still judged by its result.
 */

import { trackBackgroundTasks } from './background-tasks.mjs';
import { completionState } from './completion.mjs';
import { createJsonRecordScanner } from './streaming/json-records.mjs';

export const DEFAULT_RESULT_POLL_MS = 100;

export const DEFAULT_RESULT_CLOSE_MS = 60_000;

export function waitingForInput(messages, output) {
  const last = messages.at(-1);
  return (
    [
      'input_required',
      'waiting_for_input',
      'permission_request',
      'control_request',
    ].includes(last?.type) ||
    /^(?:waiting for (?:user )?input[.:…]*|press enter to continue[.:…]*|[^\n]{0,160}\[y\/n\]\s*[:?]?)$/i.test(
      output.slice(-256).trimEnd().split('\n').at(-1)?.trim()
    )
  );
}

/**
 * Read stream events incrementally from a growing stdout buffer
 * @param {Function} readStdout - Returns the stdout collected so far
 * @returns {Function} Returns every event parsed so far
 */
export function createStdoutMessageReader(readStdout) {
  const scanner = createJsonRecordScanner();
  const messages = new RecordWindow();
  let scanned = 0;
  return () => {
    const stdout = readStdout() || '';
    if (stdout.length > scanned) {
      for (const event of scanner.write(stdout.slice(scanned))) {
        if (event.type === 'json') {
          for (const item of Array.isArray(event.value)
            ? event.value
            : [event.value]) {
            messages.push(item);
          }
        }
      }
      scanned = stdout.length;
    }
    return messages.items;
  };
}

/**
 * Whether the main thread has ended its turn with a final result
 * @param {string} tool - Tool name
 * @param {Object[]} messages - Stream events
 * @returns {boolean}
 */
export function hasFinalResult(tool, messages) {
  const state = completionState(tool, messages);
  return [
    'completed',
    'failed',
    'cancelled',
    'interrupted',
    'no-work',
  ].includes(state);
}

/**
 * Wait for a process to exit, stopping it when it outlives its result
 * @param {Object} options - Options
 * @param {string} options.tool - Tool name
 * @param {Function} options.waitForExit - Resolves with the exit code
 * @param {Function} options.terminate - Stops the process group
 * @param {Function} options.readMessages - Returns the events seen so far
 * @param {number} [options.closeTimeoutMs] - Time the process may stay after
 *   its result once no background task runs; not finite waits forever
 * @param {number} [options.backgroundWaitMs=0] - Extra time granted
 *   while background tasks still run; not finite leaves them to the tool's
 *   own ceiling
 * @param {number} [options.pollMs] - Poll interval
 * @returns {Promise<{exitCode: number, terminatedAfterResult: boolean}>}
 */
export async function waitForExitAfterResult({
  tool,
  waitForExit,
  terminate,
  readMessages,
  closeTimeoutMs = DEFAULT_RESULT_CLOSE_MS,
  readOutput = () => '',
  backgroundWaitMs = 0,
  pollMs = DEFAULT_RESULT_POLL_MS,
}) {
  const exit = waitForExit();
  if (!Number.isFinite(closeTimeoutMs)) {
    return { exitCode: await exit, terminatedAfterResult: false };
  }

  let exited = false;
  let wake;
  const done = () => {
    exited = true;
    wake?.();
  };
  exit.then(done, done);
  let resultAt = null;
  let idleAt = null;
  while (!exited) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, pollMs);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    if (exited) {
      break;
    }
    const messages = readMessages();
    const final = hasFinalResult(tool, messages);
    if (!final && !waitingForInput(messages, readOutput())) {
      resultAt = null;
      idleAt = null;
      continue;
    }
    const now = Date.now();
    resultAt ??= now;
    const running = trackBackgroundTasks(messages).running.length > 0;
    idleAt = running ? null : (idleAt ?? now);
    const idleExpired = elapsed(now, idleAt, closeTimeoutMs);
    const backgroundExpired = elapsed(
      now,
      resultAt,
      backgroundWaitMs + closeTimeoutMs
    );
    if (idleExpired || backgroundExpired) {
      terminate();
      return { exitCode: await exit, terminatedAfterResult: final };
    }
  }
  return { exitCode: await exit, terminatedAfterResult: false };
}

function elapsed(now, start, limit) {
  return start !== null && Number.isFinite(limit) && now - start >= limit;
}
