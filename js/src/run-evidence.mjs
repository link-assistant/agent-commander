import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { redact } from './connectors/diagnostics.mjs';

function termination({
  mainOomKilled,
  oomEvents,
  mainAlive,
  manualStop,
  childExitCode,
  executed,
  signal,
  wrapperExitCode,
}) {
  if (manualStop === true) {
    return 'manual-stop';
  }
  if (mainOomKilled === true && mainAlive !== true) {
    return 'main-oom';
  }
  if (mainAlive === true && oomEvents > 0) {
    return 'surviving-oom';
  }
  if (executed === false && wrapperExitCode === 124) {
    return 'pre-execution-timeout';
  }
  if (signal === 'SIGKILL' || childExitCode === 137) {
    return 'unknown-sigkill';
  }
  if (Number.isInteger(childExitCode) && childExitCode !== 0) {
    return 'child-error';
  }
  if (Number.isInteger(wrapperExitCode) && wrapperExitCode !== 0) {
    return 'wrapper-error';
  }
  return null;
}

function providerKind(metadata, external) {
  if (external.malformed === true) {
    return 'malformed';
  }
  if (metadata.limitReached) {
    return 'quota';
  }
  const status = external.httpStatus ?? metadata.apiErrorStatus;
  if ([401, 403].includes(status) || metadata.errorType === 'auth_refused') {
    return 'login';
  }
  if (external.modelUnavailable === true) {
    return 'model-unavailable';
  }
  if (status === 429 || status >= 500 || external.networkFailure === true) {
    return 'transient';
  }
  if (external.providerError === true) {
    return 'provider-error';
  }
  return null;
}

/** Merge only caller-owned facts for this attempt. Exit 137 does not establish OOM. */
export function assessEvidence(metadata, external = {}) {
  const facts = {
    ...external,
    childExitCode: external.childExitCode ?? metadata.exitCode,
    signal: external.signal ?? metadata.signal,
  };
  const stop = termination(facts);
  const provider = providerKind(metadata, external);
  const missing = [];
  if (stop === 'unknown-sigkill') {
    missing.push('kill-source');
  }
  const deadline = external.resetEpochSeconds ?? metadata.limitResetsAt;
  const resetAt =
    Number.isSafeInteger(deadline) && deadline > 0 ? deadline : null;
  if (provider === 'quota' && !resetAt) {
    missing.push('reset-deadline');
  }
  const safe = external.accepted === false || external.executed === false;
  const error = metadata.errorMessage;
  return {
    stop,
    provider,
    childExitCode: facts.childExitCode,
    wrapperExitCode: external.wrapperExitCode ?? null,
    signal: facts.signal,
    resetAt,
    missing,
    retrySafe: safe && ['transient', 'quota'].includes(provider) && !stop,
    error: error ? redact(error).slice(0, 512) : null,
  };
}

const bindings = ['attemptId', 'writerId', 'sessionId', 'accountId'];
/** Read a private producer envelope, never use a guessed filename as authority. */
export async function verifiedSessionFacts(file, expected) {
  if (process.platform === 'win32') {
    throw new Error('Owner checks require Unix');
  }
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      stat.mode & 0o077 ||
      stat.size > 1048576
    ) {
      return null;
    }
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead !== stat.size) {
      return null;
    }
    const record = JSON.parse(buffer.toString());
    if (
      record?.schema !== 1 ||
      !bindings.every(
        (key) =>
          typeof expected[key] === 'string' &&
          expected[key] &&
          expected[key] === record[key]
      )
    ) {
      return null;
    }
    return {
      limitReached: record.limitReached === true,
      resetAt: Number.isSafeInteger(record.resetAt) ? record.resetAt : null,
    };
  } finally {
    await handle.close();
  }
}

// Opting into bound evidence excludes all implicit transcript searches.
export async function applySessionEvidence(metadata, expected) {
  if (
    !expected ||
    expected.sessionId !== metadata.sessionId ||
    (metadata.attemptId && metadata.attemptId !== expected.attemptId)
  ) {
    return;
  }
  const facts = await verifiedSessionFacts(expected.file, expected).catch(
    () => null
  );
  if (facts?.limitReached && !metadata.success && !metadata.limitReached) {
    metadata.limitReached = true;
    metadata.limitSource = 'verified-session';
    metadata.limitResetsAt = facts.resetAt;
  }
}
