/**
 * HTTP status of a failed API request, for every tool (issues #67, #69).
 *
 * - Claude reports it as `result.api_error_status`, and every retry as a
 *   `{"type":"system","subtype":"api_retry","error_status":401}` event.
 * - Codex has no structured field: the status is only in the text of its
 *   `turn.failed` / `error` events (`unexpected status 401 Unauthorized: ...`).
 */

/** Statuses that refuse the credential: retrying cannot succeed. */
export const AUTH_REFUSAL_STATUSES = Object.freeze([401, 403]);

// codex-rs `UnexpectedResponseError` Display: `unexpected status {status}: ...`
// (also wrapped in `Reconnecting... 1/5 (unexpected status 401 ...)`).
const CODEX_STATUS_PATTERN = /\bunexpected status (\d{3})\b/i;

const isHttpStatus = (value) =>
  Number.isInteger(value) && value >= 100 && value <= 599;

/**
 * Parse the HTTP status from a Codex error text
 * @param {unknown} text - Error message
 * @returns {number|null} Status, or null when the text carries none
 */
export function httpStatusFromErrorText(text) {
  if (typeof text !== 'string') {
    return null;
  }
  const match = CODEX_STATUS_PATTERN.exec(text);
  return match ? Number(match[1]) : null;
}

function codexErrorText(event) {
  if (event?.type === 'turn.failed') {
    return event.error?.message ?? event.message ?? null;
  }
  if (event?.type === 'error') {
    return typeof event.message === 'string'
      ? event.message
      : (event.error?.message ?? null);
  }
  return null;
}

/**
 * HTTP status of the Codex failure that ended the run: the last `turn.failed`
 * event, or the last `error` event of a turn that did not complete.
 * @param {Object[]} messages - Stream events
 * @returns {number|null} Status, or null
 */
export function codexApiErrorStatus(messages) {
  const events = Array.isArray(messages) ? messages : [];
  const failed = events.findLast((event) => event?.type === 'turn.failed');
  if (failed) {
    const status = httpStatusFromErrorText(codexErrorText(failed));
    if (status !== null) {
      return status;
    }
  }
  if (events.some((event) => event?.type === 'turn.completed')) {
    return null;
  }
  for (const event of [...events].reverse()) {
    const status = httpStatusFromErrorText(codexErrorText(event));
    if (status !== null) {
      return status;
    }
  }
  return null;
}

/**
 * The HTTP status a Claude `system/api_retry` event reports
 * @param {Object} event - Stream event
 * @returns {number|null} Status, or null for any other event
 */
export function apiRetryStatus(event) {
  if (event?.type !== 'system' || event.subtype !== 'api_retry') {
    return null;
  }
  const status = Number(event.error_status);
  return isHttpStatus(status) ? status : null;
}

/**
 * Status of the last `api_retry` event in the stream
 * @param {Object[]} messages - Stream events
 * @returns {number|null} Status, or null
 */
export function lastApiRetryStatus(messages) {
  for (const event of [...(messages || [])].reverse()) {
    const status = apiRetryStatus(event);
    if (status !== null) {
      return status;
    }
  }
  return null;
}

/**
 * The 401/403 a retry event reports: the credential is refused and every
 * further retry fails the same way (issue #69).
 * @param {Object} event - Stream event
 * @returns {number|null} 401 or 403, or null
 */
export function authRefusalStatus(event) {
  const status = apiRetryStatus(event);
  return AUTH_REFUSAL_STATUSES.includes(status) ? status : null;
}

/**
 * Message for a run stopped on an authentication refusal
 * @param {Object} event - The `api_retry` event that carried the 401/403
 * @returns {string} Error message
 */
export function authRefusalMessage(event) {
  const status = apiRetryStatus(event);
  const attempt = Number.isInteger(event?.attempt) ? event.attempt : null;
  const max = Number.isInteger(event?.max_retries) ? event.max_retries : null;
  const retry =
    attempt === null
      ? ''
      : ` at retry ${attempt}${max === null ? '' : `/${max}`}`;
  const detail =
    typeof event?.error === 'string' && event.error ? ` (${event.error})` : '';
  return `API request refused with status ${status}${detail}; stopped${retry} by failFastOnAuthError`;
}

/**
 * The run's API error status: Claude's `result.api_error_status`, the status
 * in Codex's failure text, or, when no final result arrived (a run stopped
 * during retries), the status of the last `api_retry` event.
 * @param {Object[]} messages - Main-thread stream events
 * @returns {number|null} Status, or null
 */
export function resolveApiErrorStatus(messages) {
  const result = [...messages].reverse().find((e) => e?.type === 'result');
  const claudeStatus = Number(result?.api_error_status);
  if (isHttpStatus(claudeStatus)) {
    return claudeStatus;
  }
  const codexStatus = codexApiErrorStatus(messages);
  if (codexStatus !== null) {
    return codexStatus;
  }
  return result ? null : lastApiRetryStatus(messages);
}
