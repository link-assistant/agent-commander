//! Normalized result metadata for tool-specific agent output.

use crate::api_status::{
    api_retry_status, auth_refusal_message, last_api_retry_status, resolve_api_error_status,
};
use crate::background_tasks::{
    assess_background_tasks, extract_observed_models, is_real_model_id, BackgroundTask,
    StoppedBackgroundTask,
};
use crate::completion::{completion_state, outcome_messages};
use crate::context_usage::{extract_context_usage, ContextUsage};
use crate::error_text::first_error_text;
use crate::executor::signal_from_exit_code;
use crate::structured_output::extract_structured_output;
use crate::usage_limit::{
    classify_debug_lines, detect_usage_limit_sources, is_recoverable_tool_error, split_output,
    UsageLimitVerdict,
};
use crate::usage_windows::{extract_usage_windows, UsageWindow};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::sync::LazyLock;

/// Pricing details derived from a tool's public pricing estimate.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingInfo {
    pub total_cost_usd: f64,
    pub source: String,
}

/// Stable metadata that summarizes a completed agent run across tools.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultMetadata {
    pub tool: String,
    pub exit_code: Option<i32>,
    /// Signal that ended the process (`SIGTERM`, `SIGKILL`, ...), if any
    pub signal: Option<String>,
    pub success: bool,
    #[serde(default)]
    pub outcome: String,
    #[serde(default)]
    pub terminal_event: Option<String>,
    #[serde(default)]
    pub attempt_id: Option<String>,
    #[serde(default)]
    pub stage: String,
    #[serde(default)]
    pub accounting: Value,
    #[serde(default)]
    pub capture: Value,
    /// The caller stopped the process after its final result
    pub terminated_after_result: bool,
    pub session_id: Option<String>,
    pub limit_reached: bool,
    pub limit_reset_time: Option<String>,
    pub limit_timezone: Option<String>,
    /// Exact reset epoch (seconds) when a structured source reports one
    pub limit_resets_at: Option<i64>,
    /// Limit window from a structured source (`five_hour`, `seven_day`, ...)
    pub limit_window: Option<String>,
    /// Where a limit found outside the output came from (`codex-rollout`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_source: Option<String>,
    /// Usage windows the run reported (Claude `rate_limit_event`, Codex
    /// `rate_limits`), newest value per window
    #[serde(default)]
    pub usage_windows: Vec<UsageWindow>,
    /// Context-window fill of the main thread (issue #57)
    #[serde(default)]
    pub context_usage: Option<ContextUsage>,
    pub anthropic_total_cost_usd: Option<f64>,
    pub public_pricing_estimate: Option<f64>,
    pub pricing_info: Option<PricingInfo>,
    pub result_summary: Option<String>,
    /// Final answer shaped by the `json_schema` launch option (issue #57)
    #[serde(default)]
    pub structured_output: Option<Value>,
    pub result_model_usage: Option<Value>,
    /// Real model ids seen in the stream: main thread first, then subagents
    pub observed_models: Vec<String>,
    /// Main-thread model observed last
    pub observed_model: Option<String>,
    pub stream_token_usage: Option<Value>,
    pub sub_agent_calls: Option<Vec<Value>>,
    pub error_during_execution: bool,
    pub error_type: Option<String>,
    pub error_message: Option<String>,
    /// Claude `result.api_error` (or the API error message's `error`)
    pub api_error: Option<String>,
    /// HTTP status of the failed API request: Claude's
    /// `result.api_error_status`, the status in Codex's `turn.failed` text
    /// (issue #67), or the last `api_retry` status of a run stopped during
    /// retries (issue #69)
    pub api_error_status: Option<i64>,
    /// Status of the last Claude `system/api_retry` event (issue #69)
    pub api_retry_status: Option<i64>,
    pub terminal_reason: Option<String>,
    pub request_id: Option<String>,
    /// Background tasks that never reported an end
    pub running_background_tasks: Vec<BackgroundTask>,
    /// Background tasks stopped while the main thread was idle
    pub background_tasks_stopped: u64,
    pub stopped_background_tasks: Vec<StoppedBackgroundTask>,
    /// Claude's print-mode background wait ceiling, when it announced one
    pub print_wait_ceiling_seconds: Option<u64>,
}

/// Inputs used to build normalized result metadata.
#[derive(Debug, Clone, Default)]
pub struct BuildMetadataOptions<'a> {
    pub tool: &'a str,
    pub exit_code: i32,
    pub plain_output: &'a str,
    pub parsed_output: Option<&'a [Value]>,
    pub session_id: Option<String>,
    pub usage: Option<Value>,
    /// Signal that ended the process; inferred from a 128 + N exit code when `None`
    pub signal: Option<String>,
    /// The caller stopped the process after its final result
    pub terminated_after_result: bool,
    /// A `json_schema` was passed; enables reading Codex's final message as
    /// the structured output
    pub structured_output_requested: bool,
    /// The `api_retry` event that stopped the run under
    /// `fail_fast_on_auth_error` (issue #69)
    pub auth_refusal: Option<Value>,
}

#[derive(Debug, Clone, Default)]
struct ExecutionError {
    has_error: bool,
    error_type: Option<String>,
    message: Option<String>,
}

fn parse_json_messages(output: &str) -> Vec<Value> {
    crate::streaming::parse_json_records(output)
        .into_iter()
        .flat_map(|value| match value {
            Value::Array(values) => values,
            message => vec![message],
        })
        .collect()
}

fn text_from_value(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Some(Value::Array(values)) => {
            let text = values
                .iter()
                .filter_map(|item| text_from_value(Some(item)))
                .collect::<Vec<_>>()
                .join("\n");
            if text.trim().is_empty() {
                None
            } else {
                Some(text)
            }
        }
        Some(Value::Object(map)) => {
            for key in [
                "text", "content", "result", "response", "summary", "message",
            ] {
                if let Some(text) = text_from_value(map.get(key)) {
                    return Some(text);
                }
            }
            None
        }
        _ => None,
    }
}

fn tail_chars(value: &str, max_chars: usize) -> String {
    let chars = value.chars().collect::<Vec<_>>();
    let start = chars.len().saturating_sub(max_chars);
    chars[start..].iter().collect()
}

fn extract_result_summary(messages: &[Value], plain_output: &str) -> Option<String> {
    let keys = [
        "result",
        "response",
        "summary",
        "result_summary",
        "resultSummary",
        "final_answer",
        "finalAnswer",
        "text",
        "content",
        "message",
    ];

    for message in messages.iter().rev() {
        if !message.is_object() {
            continue;
        }

        for key in keys {
            if let Some(text) = text_from_value(message.get(key)) {
                return Some(text);
            }
        }

        if message["method"] == "item/completed"
            && message["params"]["item"]["type"] == "agentMessage"
        {
            if let Some(text) = text_from_value(message.pointer("/params/item/text")) {
                return Some(text);
            }
        }
        let nested_text = text_from_value(message.pointer("/part/text"))
            .or_else(|| text_from_value(message.pointer("/item/content")))
            .or_else(|| text_from_value(message.pointer("/item/text")))
            .or_else(|| text_from_value(message.pointer("/delta/text")));
        if nested_text.is_some() {
            return nested_text;
        }
    }

    let trimmed = plain_output.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(tail_chars(trimmed, 4000))
    }
}

fn first_number(messages: &[Value], keys: &[&str]) -> Option<f64> {
    for message in messages.iter().rev() {
        for key in keys {
            if let Some(value) = message.get(*key).and_then(Value::as_f64) {
                return Some(value);
            }
        }
    }

    None
}

fn extract_result_model_usage(messages: &[Value]) -> Option<Value> {
    for message in messages.iter().rev() {
        for key in [
            "resultModelUsage",
            "result_model_usage",
            "modelUsage",
            "model_usage",
            "usage_by_model",
        ] {
            if let Some(value) = message.get(key) {
                if value.is_object() {
                    return Some(value.clone());
                }
            }
        }
    }

    if let Some(models) = messages
        .iter()
        .rev()
        .find_map(|m| m.pointer("/stats/models"))
    {
        return Some(models.clone());
    }
    let mut usage_by_model = Map::new();
    for message in messages {
        let model = message
            .get("model")
            .or_else(|| message.pointer("/message/model"))
            .or_else(|| message.pointer("/part/model"))
            .and_then(Value::as_str)
            .filter(|model| is_real_model_id(model));
        let usage = message
            .get("usage")
            .or_else(|| message.pointer("/message/usage"))
            .or_else(|| message.pointer("/part/tokens"));

        if let (Some(model), Some(usage)) = (model, usage) {
            let entry = usage_by_model
                .entry(model.to_string())
                .or_insert_with(|| Value::Array(Vec::new()));
            if let Value::Array(values) = entry {
                values.push(usage.clone());
            }
        }
    }

    if usage_by_model.is_empty() {
        None
    } else {
        Some(Value::Object(usage_by_model))
    }
}

fn extract_sub_agent_calls(messages: &[Value]) -> Option<Vec<Value>> {
    let mut calls = Vec::new();

    for message in messages {
        for key in [
            "subAgentCalls",
            "sub_agent_calls",
            "subAgents",
            "sub_agents",
        ] {
            if let Some(Value::Array(values)) = message.get(key) {
                calls.extend(values.iter().cloned());
            }
        }

        let step = &message["step_update"];
        if step["state"] == "DONE" || (step["state"] == "ERROR" && step["step_type"] == "tool") {
            if let Some(agents) = step
                .pointer("/subagent_info/subagents")
                .and_then(Value::as_array)
            {
                for agent in agents {
                    calls.push(json!({
                        "type": agent.get("type_name").or_else(|| agent.get("role")),
                        "description": agent.get("role").or_else(|| agent.get("type_name")),
                        "sessionId": agent["conversation_id"],
                    }));
                }
            }
        }
        if let Some(blocks) = message
            .pointer("/message/content")
            .and_then(Value::as_array)
        {
            for block in blocks {
                if block["type"] == "tool_use"
                    && matches!(block["name"].as_str(), Some("Task" | "Agent"))
                {
                    calls.push(json!({
                        "type": "tool_use",
                        "id": block["id"],
                        "name": block["name"],
                        "status": "started",
                        "summary": block.pointer("/input/description"),
                    }));
                }
            }
        }

        let message_type = message
            .pointer("/item/type")
            .or_else(|| message.get("type"))
            .or_else(|| message.get("item_type"))
            .and_then(Value::as_str);
        if let Some(message_type) = message_type {
            let lower = message_type.to_ascii_lowercase();
            if lower.contains("sub_agent")
                || lower.contains("sub-agent")
                || lower.contains("subagent")
                || lower.contains("collab")
            {
                calls.push(json!({
                    "type": message_type,
                    "id": message
                        .get("id")
                        .or_else(|| message.get("call_id"))
                        .or_else(|| message.pointer("/item/id"))
                        .cloned()
                        .unwrap_or(Value::Null),
                    "name": message
                        .get("name")
                        .or_else(|| message.get("tool"))
                        .or_else(|| message.pointer("/item/name"))
                        .cloned()
                        .unwrap_or(Value::Null),
                    "status": message
                        .pointer("/item/status")
                        .or_else(|| message.get("status"))
                        .or_else(|| message.get("state"))
                        .cloned()
                        .unwrap_or(Value::Null),
                    "summary": extract_result_summary(std::slice::from_ref(message), ""),
                }));
            }
        }
    }

    if calls.is_empty() {
        None
    } else {
        Some(calls)
    }
}

/// Claude's synthetic API error message carries the error code as a string
/// (`"error":"rate_limit"`) and the readable text in its content.
fn api_error_code(messages: &[Value]) -> Option<&str> {
    messages
        .iter()
        .rev()
        .find(|event| {
            event["type"] == "assistant"
                && event["is_api_error_message"] == true
                && event["error"].is_string()
        })
        .and_then(|event| event["error"].as_str())
}

fn non_empty_str(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

fn extract_error_from_messages(messages: &[Value]) -> ExecutionError {
    let code = api_error_code(messages);
    for message in messages.iter().rev() {
        if !message.is_object() || is_recoverable_tool_error(message) {
            // A failed tool call is returned to the model; it does not decide the run.
            continue;
        }
        let message_type = non_empty_str(message.get("type"))
            .or_else(|| non_empty_str(message.get("subtype")))
            .or_else(|| non_empty_str(message.pointer("/item/type")));
        let is_error = message.get("is_error").and_then(Value::as_bool) == Some(true)
            || message
                .get("error")
                .is_some_and(|e| !e.is_null() && e != &Value::Bool(false) && e != "")
            || matches!(message_type, Some("error" | "step_error" | "turn.failed"))
            || message["status"] == "error"
            || message["subtype"]
                .as_str()
                .is_some_and(|s| s.starts_with("error"));

        if !is_error {
            continue;
        }

        let error = message.get("error");
        let object_error = error.filter(|value| value.is_object());
        let string_error = non_empty_str(error);
        let error_type = object_error
            .and_then(|value| {
                ["type", "code", "name"]
                    .iter()
                    .find_map(|key| non_empty_str(value.get(*key)))
            })
            .or(string_error)
            .or_else(|| non_empty_str(message.get("errorType")))
            .or_else(|| non_empty_str(message.get("error_type")))
            .or_else(|| {
                (message_type == Some("result"))
                    .then(|| non_empty_str(message.get("api_error")).or(code))
                    .flatten()
            })
            .or(message_type)
            .unwrap_or("execution_error")
            .to_string();
        let error_message = object_error
            .map(|value| first_error_text(&[value], ""))
            .filter(|text| !text.is_empty())
            .or_else(|| text_from_value(message.get("message")))
            .or_else(|| text_from_value(message.get("result")))
            .or_else(|| string_error.map(ToString::to_string))
            .unwrap_or_else(|| "Execution failed".to_string());

        return ExecutionError {
            has_error: true,
            error_type: Some(error_type),
            message: Some(error_message),
        };
    }

    ExecutionError::default()
}

static PREFERRED_EXIT_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:error\b|fatal:|(?:/\S*/)?(?:ba|z)?sh:\s)").expect("valid pattern")
});

/// A `tracing` log line (`2026-01-01T00:00:00.000Z DEBUG ...`) names no exit reason.
static TRACING_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\S*?\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+(?:TRACE|DEBUG|INFO|WARN|ERROR)\s")
        .expect("valid pattern")
});

/// The reason a process exited is a plain text line: JSON records, the
/// `ANTHROPIC_LOG=debug` dump and its base64 bodies are not (hive-mind#3570).
fn exit_reason_line(plain_output: &str) -> Option<String> {
    let (_, lines) = split_output(plain_output);
    let debug = classify_debug_lines(&lines);
    let candidates: Vec<&str> = lines
        .iter()
        .enumerate()
        .filter(|(index, _)| !debug.debug_lines.contains(index))
        .map(|(_, line)| line.trim())
        .filter(|line| !line.is_empty() && !TRACING_LINE.is_match(line))
        .collect();
    candidates
        .iter()
        .rev()
        .find(|line| PREFERRED_EXIT_LINE.is_match(line))
        .or_else(|| candidates.last())
        .map(|line| (*line).to_string())
}

fn exit_code_error(exit_code: i32, signal: Option<&str>, plain_output: &str) -> ExecutionError {
    let reason = exit_reason_line(plain_output);
    let Some(signal) = signal else {
        return ExecutionError {
            has_error: true,
            error_type: Some("exit_code".to_string()),
            message: reason.or_else(|| Some(format!("Process exited with code {exit_code}"))),
        };
    };
    // A signal is the cause; a preferred error line may still say why it came.
    let preferred = reason
        .filter(|line| PREFERRED_EXIT_LINE.is_match(line))
        .map(|line| format!(": {line}"))
        .unwrap_or_default();
    ExecutionError {
        has_error: true,
        error_type: Some("signal".to_string()),
        message: Some(format!(
            "Process exited with code {exit_code} ({signal}){preferred}"
        )),
    }
}

fn detect_execution_error(
    tool: &str,
    exit_code: i32,
    signal: Option<&str>,
    plain_output: &str,
    messages: &[Value],
) -> ExecutionError {
    if tool == "agent" {
        let detected = crate::tools::agent::detect_errors(
            &messages
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        );
        if detected.has_error {
            return ExecutionError {
                has_error: true,
                error_type: detected
                    .error_type
                    .or_else(|| Some("execution_error".to_string())),
                message: detected
                    .message
                    .or_else(|| Some("Execution failed".to_string())),
            };
        }
    }

    let message_error = extract_error_from_messages(messages);
    if message_error.has_error {
        return message_error;
    }

    if exit_code != 0 {
        return signal
            .is_none()
            .then(|| error_record_in_output(plain_output))
            .flatten()
            .unwrap_or_else(|| exit_code_error(exit_code, signal, plain_output));
    }

    ExecutionError::default()
}

/// A process that failed without an error event on stdout may have written it
/// to stderr: Agent prints its fatal errors there (agent `src/cli/output.ts`
/// `outputError`; hive-mind `agent.lib.mjs` scans both streams). Only explains
/// a failed exit, so diagnostics cannot fail a successful run.
fn error_record_in_output(plain_output: &str) -> Option<ExecutionError> {
    let records: Vec<Value> = parse_json_messages(plain_output)
        .into_iter()
        .filter(|record| record.get("type").and_then(Value::as_str) == Some("error"))
        .collect();
    Some(extract_error_from_messages(&records)).filter(|error| error.has_error)
}

struct ApiErrorDetails {
    api_error: Option<String>,
    api_error_status: Option<i64>,
    api_retry_status: Option<i64>,
    terminal_reason: Option<String>,
    request_id: Option<String>,
}

/// API failure details from Claude's last `result` or its API error message,
/// with the HTTP status of every tool (issues #67, #69).
fn extract_api_error_details(messages: &[Value], auth_refusal: Option<&Value>) -> ApiErrorDetails {
    let result = messages
        .iter()
        .rev()
        .find(|event| event["type"] == "result");
    let api_message = messages
        .iter()
        .rev()
        .find(|event| event["type"] == "assistant" && event["is_api_error_message"] == true);
    let text = |event: Option<&Value>, key: &str| {
        event
            .and_then(|event| event.get(key))
            .and_then(Value::as_str)
            .map(String::from)
    };
    ApiErrorDetails {
        api_error: text(result, "api_error")
            .or_else(|| text(result, "error"))
            .or_else(|| text(api_message, "error")),
        api_error_status: auth_refusal
            .map_or_else(|| resolve_api_error_status(messages), api_retry_status),
        api_retry_status: last_api_retry_status(messages),
        terminal_reason: text(result, "terminal_reason"),
        request_id: text(result, "request_id").or_else(|| text(api_message, "request_id")),
    }
}

fn extract_session_id(explicit_session_id: Option<String>, messages: &[Value]) -> Option<String> {
    if explicit_session_id.is_some() {
        return explicit_session_id;
    }
    if let Some(id) = messages
        .iter()
        .rev()
        .filter(|m| m["event"] == "result")
        .find_map(|m| m.pointer("/result/conversation_id").and_then(Value::as_str))
    {
        return Some(id.to_owned());
    }

    for message in messages {
        for key in [
            "session_id",
            "sessionId",
            "sessionID",
            "thread_id",
            "threadId",
            "conversation_id",
            "conversationId",
        ] {
            if let Some(session_id) = message.get(key).and_then(Value::as_str) {
                return Some(session_id.to_string());
            }
        }
    }

    None
}

fn public_pricing_estimate(tool: &str, usage: Option<&Value>) -> Option<f64> {
    if usage?.get("costCoverage").is_some() {
        return None;
    }
    if tool != "agent" && tool != "opencode" {
        return None;
    }

    usage
        .and_then(|value| value.get("totalCost").or_else(|| value.get("totalCostUSD")))
        .and_then(Value::as_f64)
}

/// Build stable, caller-facing metadata from tool-specific agent output.
pub fn build_normalized_result_metadata(options: BuildMetadataOptions<'_>) -> ResultMetadata {
    let all_messages = options.parsed_output.map_or_else(
        || parse_json_messages(options.plain_output),
        <[Value]>::to_vec,
    );
    let messages: Vec<_> = crate::completion::main_events(&all_messages)
        .cloned()
        .collect();
    let signal = options
        .signal
        .clone()
        .or_else(|| signal_from_exit_code(options.exit_code).map(String::from));
    let completion = completion_state(options.tool, &messages);
    // Stopping a process after its completed result is the caller's own
    // signal, not the tool's verdict (hive-mind#3015 interpretClaudeExitCode).
    let exit_forgiven = options.terminated_after_result && completion == Some("completed");
    // The raw stream contains HTTP header names (e.g.
    // "anthropic-ratelimit-unified-5h-reset") even on a successful run, so a
    // native completion event wins over the text scan (issue #37).
    let usage_limit = if completion == Some("completed") {
        UsageLimitVerdict::default()
    } else {
        detect_usage_limit_sources(options.plain_output, &messages)
    };
    let mut execution_error = detect_execution_error(
        options.tool,
        if exit_forgiven { 0 } else { options.exit_code },
        signal.as_deref(),
        options.plain_output,
        outcome_messages(options.tool, &messages),
    );
    let terminal = completion.or_else(|| {
        (options.parsed_output.is_some()
            && messages.is_empty()
            && options.plain_output.trim().is_empty())
        .then_some("incomplete")
    });
    if let Some(state) = terminal.filter(|s| *s != "completed" && !execution_error.has_error) {
        let (code, message) = crate::completion::terminal_error(state);
        execution_error = ExecutionError {
            has_error: true,
            error_type: Some(code),
            message: Some(message),
        };
    }
    let background = assess_background_tasks(
        &all_messages,
        options.plain_output,
        options.terminated_after_result,
    );
    if !execution_error.has_error && background.incomplete {
        execution_error = ExecutionError {
            has_error: true,
            error_type: Some("background_tasks_stopped".into()),
            message: background.cause.clone(),
        };
    }
    if let Some(event) = &options.auth_refusal {
        execution_error = ExecutionError {
            has_error: true,
            error_type: Some("auth_refused".into()),
            message: Some(auth_refusal_message(event)),
        };
    }
    // A server-side throttle is transient: callers retry instead of waiting for a reset.
    if execution_error.has_error && usage_limit.throttled {
        execution_error.error_type = Some("rate_limited".into());
    }
    let session_id = extract_session_id(options.session_id, &messages);
    let public_pricing_estimate = public_pricing_estimate(options.tool, options.usage.as_ref());
    let pricing_info = public_pricing_estimate.map(|total_cost_usd| PricingInfo {
        total_cost_usd,
        source: format!("{}-stream-usage", options.tool),
    });
    let (observed_models, observed_model) = extract_observed_models(&all_messages);
    let api = extract_api_error_details(&messages, options.auth_refusal.as_ref());

    let usage = options.usage.as_ref();
    let reported = usage
        .and_then(|u| {
            u["reportedCost"]
                .as_f64()
                .or_else(|| u["totalCost"].as_f64())
        })
        .or_else(|| {
            first_number(
                &messages,
                &["total_cost_usd", "totalCostUsd", "anthropicTotalCostUSD"],
            )
        });
    ResultMetadata {
        outcome: terminal
            .filter(|state| *state != "completed" || !execution_error.has_error)
            .unwrap_or(if execution_error.has_error {
                "failed"
            } else {
                "unknown"
            })
            .into(),
        terminal_event: if execution_error.has_error
            && messages.last().is_some_and(|m| m["type"] == "error")
        {
            Some("error".into())
        } else {
            crate::completion::terminal_event(options.tool, &messages)
        },
        stage: "execution".into(),
        attempt_id: messages
            .iter()
            .rev()
            .find_map(|m| m["attemptId"].as_str())
            .map(str::to_owned),
        capture: Value::Null,
        accounting: json!({"currency":"USD","reported":reported,"billed":null,"estimated":null,"pricingVersion":null,"warnings":[],"model":observed_model,
            "coverage":usage.and_then(|u|u["costCoverage"].as_str()).unwrap_or_else(|| if reported.is_some() {"complete"}else{"unknown"})}),
        tool: options.tool.to_string(),
        exit_code: Some(options.exit_code),
        signal,
        success: (options.exit_code == 0 || exit_forgiven)
            && !usage_limit.reached
            && !execution_error.has_error,
        terminated_after_result: options.terminated_after_result,
        session_id,
        limit_reached: usage_limit.reached,
        limit_reset_time: usage_limit.reset_time,
        limit_timezone: usage_limit.timezone,
        limit_resets_at: usage_limit.resets_at,
        limit_window: usage_limit.window,
        usage_windows: extract_usage_windows(&messages),
        context_usage: extract_context_usage(&all_messages),
        limit_source: None,
        anthropic_total_cost_usd: first_number(
            &messages,
            &["total_cost_usd", "totalCostUsd", "anthropicTotalCostUSD"],
        ),
        public_pricing_estimate,
        pricing_info,
        result_summary: extract_result_summary(&messages, options.plain_output),
        structured_output: extract_structured_output(
            options.tool,
            &messages,
            options.plain_output,
            options.structured_output_requested,
        ),
        result_model_usage: extract_result_model_usage(&messages),
        observed_models,
        observed_model,
        stream_token_usage: options.usage,
        sub_agent_calls: extract_sub_agent_calls(&all_messages),
        error_during_execution: execution_error.has_error,
        error_type: execution_error.error_type,
        error_message: execution_error
            .message
            .as_deref()
            .map(crate::run_evidence::safe_error),
        api_error: api.api_error,
        api_error_status: api.api_error_status,
        api_retry_status: api.api_retry_status,
        terminal_reason: api.terminal_reason,
        request_id: api.request_id,
        running_background_tasks: background.running_background_tasks,
        background_tasks_stopped: background.background_tasks_stopped,
        stopped_background_tasks: background.stopped_background_tasks,
        print_wait_ceiling_seconds: background.print_wait_ceiling_seconds,
    }
}

#[cfg(test)]
mod tests {
    use super::{build_normalized_result_metadata, BuildMetadataOptions};
    use serde_json::json;

    #[test]
    fn normalizes_codex_thread_id_and_usage() {
        let usage = json!({
            "inputTokens": 12,
            "outputTokens": 4,
        });
        let metadata = build_normalized_result_metadata(BuildMetadataOptions {
            tool: "codex",
            exit_code: 0,
            plain_output:
                "{\"type\":\"session\",\"thread_id\":\"thread-123\"}\n{\"type\":\"message\",\"content\":\"Done.\"}",
            parsed_output: None,
            session_id: None,
            usage: Some(usage.clone()),
            ..Default::default()
        });

        assert_eq!(metadata.tool, "codex");
        assert!(metadata.success);
        assert_eq!(metadata.session_id, Some("thread-123".to_string()));
        assert_eq!(metadata.result_summary, Some("Done.".to_string()));
        assert_eq!(metadata.stream_token_usage, Some(usage));
    }

    #[test]
    fn exposes_agent_pricing_and_sub_agent_calls() {
        let messages = vec![
            json!({
                "type": "collab_tool_call",
                "id": "call-1",
                "name": "worker",
                "status": "completed",
                "summary": "Worker finished."
            }),
            json!({
                "type": "message",
                "text": "Final summary."
            }),
        ];
        let usage = json!({
            "inputTokens": 100,
            "outputTokens": 40,
            "totalCost": 0.004,
            "stepCount": 1
        });
        let metadata = build_normalized_result_metadata(BuildMetadataOptions {
            tool: "agent",
            exit_code: 0,
            plain_output: "",
            parsed_output: Some(&messages),
            session_id: None,
            usage: Some(usage.clone()),
            ..Default::default()
        });

        assert_eq!(metadata.tool, "agent");
        assert!(metadata.success);
        assert_eq!(metadata.public_pricing_estimate, Some(0.004));
        assert_eq!(
            metadata
                .pricing_info
                .as_ref()
                .map(|pricing| pricing.source.as_str()),
            Some("agent-stream-usage")
        );
        assert_eq!(metadata.result_summary, Some("Final summary.".to_string()));
        let sub_agent_calls = metadata.sub_agent_calls.unwrap();
        assert_eq!(sub_agent_calls.len(), 1);
        assert_eq!(sub_agent_calls[0].get("id"), Some(&json!("call-1")));
    }
}
