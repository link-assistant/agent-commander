//! Close a process that lingers after its final result (hive-mind#1280, #3015).
//!
//! Claude Code can keep running after it wrote its `result` event: an MCP
//! server or a background task holds it open. Hive Mind waits a bounded time
//! (`HIVE_MIND_RESULT_STREAM_CLOSE_MS`) and then stops the process itself. The
//! stop is the caller's own signal, so the run is still judged by its result.
//!
//! The same watch stops a run whose API request was refused with 401/403
//! (`fail_fast_on_auth_error`, issue #69): Claude would retry the refused
//! credential until the caller's own timeout.

use crate::api_status::auth_refusal_status;
use crate::background_tasks::track_background_tasks;
use crate::completion::completion_state;
use crate::executor::ProcessHandle;
use crate::streaming::{JsonRecordEvent, JsonRecordScanner};
use serde_json::Value;
use std::io;
use std::time::{Duration, Instant};

/// Default interval between checks of a running process.
pub const DEFAULT_RESULT_POLL: Duration = Duration::from_millis(100);

/// Read stream events incrementally from a growing stdout buffer.
#[derive(Debug, Clone, Default)]
pub struct StdoutMessageReader {
    scanner: JsonRecordScanner,
    messages: Vec<Value>,
    scanned: usize,
    retained: usize,
}

impl StdoutMessageReader {
    pub fn new() -> Self {
        Self::default()
    }

    /// Scan the balanced records added since the last call and return every
    /// event parsed so far. A trailing partial value (or UTF-8 sequence) waits
    /// for the next call.
    pub fn read(&mut self, stdout: &str) -> &[Value] {
        let end = stdout.trim_end_matches(char::REPLACEMENT_CHARACTER).len();
        if end < self.scanned || !stdout.is_char_boundary(self.scanned) {
            *self = Self::new();
        }
        if end > self.scanned {
            for event in self.scanner.write(&stdout[self.scanned..end]) {
                if let JsonRecordEvent::Json { value, raw } = event {
                    if self.messages.len() >= 4096 || self.retained + raw.len() > 8 * 1024 * 1024 {
                        self.messages.clear();
                        self.retained = 0;
                    }
                    self.retained += raw.len();
                    match value {
                        Value::Array(values) => self.messages.extend(values),
                        value => self.messages.push(value),
                    }
                }
            }
            self.scanned = end;
        }
        &self.messages
    }
}

/// Whether the main thread has ended its turn with a final result.
pub fn has_final_result(tool: &str, messages: &[Value]) -> bool {
    matches!(
        completion_state(tool, messages),
        Some("completed" | "failed" | "cancelled" | "interrupted" | "no-work")
    )
}

/// How long a process may stay after its final result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResultCloseOptions {
    /// Time the process may stay after its result once no background task
    /// runs; `None` waits for it to exit
    pub close_timeout: Option<Duration>,
    /// Extra time granted while background tasks still run; `None` leaves
    /// them to the tool's own ceiling
    pub background_wait: Option<Duration>,
    /// Poll interval
    pub poll: Duration,
    /// Stop the process on the first `api_retry` event with status 401/403
    /// (issue #69)
    pub fail_fast_on_auth_error: bool,
}

/// How a watched process ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResultCloseOutcome {
    pub exit_code: i32,
    /// The process was stopped after its final result
    pub terminated_after_result: bool,
    /// The `api_retry` event that stopped the process under
    /// `fail_fast_on_auth_error`
    pub auth_refusal: Option<Value>,
}

impl Default for ResultCloseOptions {
    fn default() -> Self {
        Self {
            close_timeout: Some(Duration::from_secs(60)),
            background_wait: Some(Duration::ZERO),
            poll: DEFAULT_RESULT_POLL,
            fail_fast_on_auth_error: false,
        }
    }
}

/// Wait for a process to exit, stopping it when it outlives its result.
///
/// Returns the exit code and whether the process was stopped after its result.
pub async fn wait_for_exit_after_result(
    handle: &mut ProcessHandle,
    tool: &str,
    options: ResultCloseOptions,
) -> io::Result<(i32, bool)> {
    let outcome = watch_process_exit(handle, tool, options).await?;
    Ok((outcome.exit_code, outcome.terminated_after_result))
}

/// Wait for a process to exit, stopping it when it outlives its result or,
/// with `fail_fast_on_auth_error`, when its API request is refused with
/// 401/403.
pub async fn watch_process_exit(
    handle: &mut ProcessHandle,
    tool: &str,
    options: ResultCloseOptions,
) -> io::Result<ResultCloseOutcome> {
    let finish = |exit_code, terminated_after_result, auth_refusal| ResultCloseOutcome {
        exit_code,
        terminated_after_result,
        auth_refusal,
    };
    if options.close_timeout.is_none() && !options.fail_fast_on_auth_error {
        return Ok(finish(handle.wait_for_exit().await?, false, None));
    }
    let mut reader = StdoutMessageReader::new();
    let mut checked: usize = 0;
    let mut sizes = None;
    let mut result_at: Option<Instant> = None;
    let mut idle_at: Option<Instant> = None;
    while !handle.try_wait()? {
        tokio::time::sleep(options.poll).await;
        if handle.try_wait()? {
            break;
        }
        let lengths = handle.output_lengths();
        if result_at.is_none() && sizes == Some(lengths) {
            continue;
        }
        if handle.capture()[0].truncated && sizes != Some(lengths) {
            reader = StdoutMessageReader::new();
            checked = 0;
        }
        sizes = Some(lengths);
        let stdout = handle.evidence().unwrap_or_else(|| handle.peek_stdout());
        let messages = reader.read(&stdout);
        if options.fail_fast_on_auth_error {
            let refusal = messages[checked.min(messages.len())..]
                .iter()
                .find(|event| auth_refusal_status(event).is_some())
                .cloned();
            checked = messages.len();
            if refusal.is_some() {
                handle.terminate().await?;
                return Ok(finish(handle.wait_for_exit().await?, false, refusal));
            }
        }
        let Some(close_timeout) = options.close_timeout else {
            continue;
        };
        let finished = has_final_result(tool, messages);
        if !finished && !waiting_for_input(messages, &stdout, &handle.peek_stderr()) {
            result_at = None;
            idle_at = None;
            continue;
        }
        let now = Instant::now();
        let first_result = *result_at.get_or_insert(now);
        let running = !track_background_tasks(messages).running.is_empty();
        idle_at = if running {
            None
        } else {
            Some(idle_at.unwrap_or(now))
        };
        let idle_expired = idle_at.is_some_and(|at| now - at >= close_timeout);
        let background_expired = options
            .background_wait
            .is_some_and(|wait| now - first_result >= wait + close_timeout);
        if idle_expired || background_expired {
            handle.terminate().await?;
            return Ok(finish(handle.wait_for_exit().await?, finished, None));
        }
    }
    Ok(finish(handle.wait_for_exit().await?, false, None))
}

fn waiting_for_input(messages: &[Value], stdout: &str, stderr: &str) -> bool {
    static PROMPT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)^(?:waiting for (?:user )?input[.:…]*|press enter to continue[.:…]*|.{0,160}\[y/n\]\s*[:?]?)$").expect("valid prompt pattern")
    });
    if matches!(
        messages.last().and_then(|m| m["type"].as_str()),
        Some("input_required" | "waiting_for_input" | "permission_request" | "control_request")
    ) {
        return true;
    }
    let line = if stderr.trim().is_empty() {
        stdout
    } else {
        stderr
    }
    .trim_end()
    .lines()
    .next_back()
    .unwrap_or("")
    .trim();

    line.len() < 256 && PROMPT.is_match(line)
}
