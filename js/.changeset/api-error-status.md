---
'agent-commander': minor
---

Report the HTTP status of a failed API request the same way for every tool, and stop a run whose credential is refused:

- `metadata.apiErrorStatus` is now set for Codex too, parsed from the `unexpected status NNN` text of its `turn.failed` / `error` events (issue #67).
- The structured-output schema is passed to every tool without its top-level `$schema` dialect declaration, so Claude Code accepts zod 4 output (draft 2020-12) instead of failing with "no schema with key or ref" (issue #68).
- New `failFastOnAuthError` option: on the first Claude `api_retry` event with status 401 or 403 the run is stopped and reported as `errorType: 'auth_refused'` with `apiErrorStatus` set, instead of retrying until the caller's timeout. It defaults to on for `gateway` runs. The new `metadata.apiRetryStatus` field records the status of the last `api_retry` event, and a run stopped during retries reports it as `apiErrorStatus` (issue #69).
- On macOS, a process group whose last members are zombies answers `kill(-pgid)` with EPERM; the pipe-drain and SIGKILL-escalation timers no longer rethrow it as an uncaught error that crashed the host process.
