import { readFile } from 'node:fs/promises';
import {
  DEFAULT_KILL_AFTER_MS,
  isProcessGroupAlive,
  startCommand,
} from './executor.mjs';

// Node clamps larger values to a 1 ms timer.
export const MAX_TIMER_MS = 2 ** 31 - 1;

export function validateTimeout(value, name = 'timeoutMs', min = 1) {
  if (
    value !== undefined &&
    (!Number.isInteger(value) || value < min || value > MAX_TIMER_MS)
  ) {
    throw new Error(
      `${name} must be an integer from ${min} to ${MAX_TIMER_MS} milliseconds`
    );
  }
}

async function signalIsolatedRun({ dockerCidFile, screenName, env }, signal) {
  let command;
  if (dockerCidFile) {
    const id = (await readFile(dockerCidFile, 'utf8').catch(() => '')).trim();
    if (/^[a-f0-9]{64}$/.test(id)) {
      command = `docker kill --signal=${signal} ${id}`;
    }
  } else if (screenName) {
    // The calling controller supplies a shell-quoted screen session name.
    command = `screen -S ${screenName} -X quit`;
  }
  if (!command) {
    return false;
  }
  const control = await startCommand(command, { attached: false, env });
  const timer = setTimeout(
    () => control.terminate('SIGKILL'),
    DEFAULT_KILL_AFTER_MS
  );
  try {
    return (await control.waitForExit()) === 0;
  } finally {
    clearTimeout(timer);
  }
}

/** Enforce the deadline even when the caller waits before collecting the result. */
export function watchRunDeadline(handle, timeoutMs, gracePeriod, isolation) {
  let expired;
  const exited = handle.waitForExit();
  const timer = setTimeout(() => {
    if (!handle.getOutput().hasExited) {
      expired = closeTimedOutRun(handle, exited, gracePeriod(), isolation);
      expired.catch(() => {}); // The caller can collect the result later.
    }
  }, timeoutMs);
  const completed = exited.then(() => clearTimeout(timer));
  return async () => {
    await completed;
    await expired;
    return Boolean(expired);
  };
}

async function closeTimedOutRun(handle, exited, grace, isolation) {
  let forcing = false;
  const localTerm = () => {
    if (!forcing) {
      handle.terminate('SIGTERM', { killAfterMs: null });
    }
  };
  const term = signalIsolatedRun(isolation, 'TERM').then((sent) => {
    if (!sent) {
      localTerm();
    }
  }, localTerm);

  let timer;
  const graceElapsed = new Promise((resolve) => {
    timer = setTimeout(resolve, grace);
  });
  const runExited = exited.then(() => {
    // If the wrapper closed its output before a descendant exited, the group
    // still needs its SIGKILL escalation.
    if (!isProcessGroupAlive(handle.process.pid)) {
      return false;
    }
    return graceElapsed.then(() => true);
  });
  const force = await Promise.race([graceElapsed.then(() => true), runExited]);
  clearTimeout(timer);
  if (force) {
    forcing = true;
    await signalIsolatedRun(isolation, 'KILL').catch(() => false);
    handle.terminate('SIGKILL');
  }
  await term;
}
