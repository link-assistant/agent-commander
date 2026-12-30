//! Native terminal events, independent of process exit status.
use serde_json::Value;
fn special(value: &str) -> Option<&'static str> {
    match value.to_ascii_lowercase().as_str() {
        "aborted" | "cancelled" | "canceled" | "turn.cancelled" => Some("cancelled"),
        "turn.interrupted" | "interrupted" => Some("interrupted"),
        "input_required" | "waiting_for_input" | "permission_request" | "control_request" => {
            Some("waiting")
        }
        "no_work" | "no-work" => Some("no-work"),
        _ => None,
    }
}

pub(crate) fn child_event(frame: &Value) -> bool {
    !frame["parent_tool_use_id"].is_null()
        || !frame["parentSessionID"].is_null()
        || !frame["subagentId"].is_null()
}

pub(crate) fn starts_attempt(frame: &Value) -> bool {
    matches!(
        frame["type"].as_str(),
        Some("turn.started" | "step_start" | "init" | "agent_start")
    )
}

pub fn main_events(messages: &[Value]) -> impl DoubleEndedIterator<Item = &Value> {
    let main = messages.iter().filter(|m| !child_event(m));
    let attempt = main
        .clone()
        .rev()
        .filter(|m| starts_attempt(m))
        .find_map(|m| m["attemptId"].as_str())
        .or_else(|| main.clone().rev().find_map(|m| m["attemptId"].as_str()));
    let active = main.filter(move |m| {
        attempt.is_none() || m["attemptId"].is_null() || m["attemptId"].as_str() == attempt
    });
    let turn = active
        .clone()
        .rev()
        .filter(|m| m["type"] == "turn.started")
        .find_map(|m| m["turn_id"].as_str());
    active
        .filter(move |m| turn.is_none() || m["turn_id"].is_null() || m["turn_id"].as_str() == turn)
}

pub fn terminal_error(state: &str) -> (String, String) {
    match state {
        "incomplete" => (
            "incomplete_stream".into(),
            "Process exited before the native completion event".into(),
        ),
        "failed" => ("terminal_failure".into(), "Native turn failed".into()),
        _ => (state.into(), format!("Native turn {state}")),
    }
}

pub fn terminal_event(tool: &str, messages: &[Value]) -> Option<String> {
    main_events(messages)
        .rev()
        .find(|m| {
            completion_state(tool, std::slice::from_ref(*m)).is_some()
                || m["method"] == "turn/completed"
        })
        .and_then(|m| {
            m.get("type")
                .or_else(|| m.get("event"))
                .or_else(|| m.get("method"))
        })
        .and_then(Value::as_str)
        .filter(|s| {
            s.len() <= 48
                && s.chars()
                    .all(|c| c.is_ascii_alphabetic() || "_./-".contains(c))
        })
        .map(str::to_owned)
}

pub fn completion_state(tool: &str, messages: &[Value]) -> Option<&'static str> {
    if let Some(state) = protocol_completion(tool, messages) {
        return Some(state);
    }
    let mut state = None;
    for event in main_events(messages) {
        let kind = event["type"].as_str().unwrap_or("");
        let reason = event["part"]["reason"]
            .as_str()
            .or_else(|| event["result"]["status"].as_str())
            .or_else(|| event["status"].as_str());
        if let Some(outcome) = special(kind).or_else(|| {
            if matches!(kind, "result" | "step_finish" | "turn.failed")
                || event["event"] == "result"
            {
                reason.and_then(special)
            } else {
                None
            }
        }) {
            state = Some(outcome);
            continue;
        }
        if tool == "gemini"
            && kind.is_empty()
            && event["stats"].is_object()
            && (event.get("response").is_some() || event["error"].is_object())
        {
            state = Some(if event["error"].is_object() {
                "failed"
            } else {
                "completed"
            });
        }
        match tool {
            "pi" => match kind {
                "session" | "agent_start" | "turn_start" | "auto_retry_start" => {
                    state = Some("incomplete");
                }
                "agent_end" if event["willRetry"] == true => state = Some("incomplete"),
                "agent_end" => {
                    let reason = event["messages"]
                        .as_array()
                        .and_then(|messages| {
                            messages.iter().rev().find(|m| m["role"] == "assistant")
                        })
                        .and_then(|m| m["stopReason"].as_str());
                    state = Some(if reason == Some("aborted") {
                        "cancelled"
                    } else if reason == Some("error") {
                        "failed"
                    } else {
                        "completed"
                    });
                }
                "agent_settled" if event["aborted"] == true => state = Some("cancelled"),
                _ => {}
            },
            "agy" | "antigravity" => {
                let status = if event["event"] == "result" {
                    &event["result"]["status"]
                } else {
                    &event["status"]
                };
                if let Some(value) = status.as_str() {
                    state = Some(if value == "SUCCESS" {
                        "completed"
                    } else {
                        "failed"
                    });
                } else if event["event"] == "init" {
                    state = Some("incomplete");
                }
            }
            "codex" => match kind {
                "thread.started" | "turn.started" => state = Some("incomplete"),
                "turn.completed" => state = Some("completed"),
                "turn.failed" => state = Some("failed"),
                _ => {}
            },
            "opencode" | "agent" => match kind {
                "step_start" => state = Some("incomplete"),
                "step_finish" => {
                    state = Some(
                        match event.pointer("/part/reason").and_then(Value::as_str) {
                            Some("tool-calls") => "incomplete",
                            // The step ended on an API error (hive-mind#3570).
                            Some("error") => "failed",
                            _ => "completed",
                        },
                    );
                }
                _ => {}
            },
            _ => {
                if kind == "init"
                    || (kind == "system" && event["subtype"] == "init")
                    || kind == "assistant"
                {
                    state = Some("incomplete");
                }
                if kind == "result" {
                    let failed = event["is_error"] == true
                        || event["status"] == "error"
                        || event["subtype"]
                            .as_str()
                            .is_some_and(|s| s.starts_with("error"));
                    state = Some(if failed { "failed" } else { "completed" });
                }
            }
        }
    }
    state
}

pub fn outcome_messages<'a>(tool: &str, messages: &'a [Value]) -> &'a [Value] {
    if completion_state(tool, messages) != Some("completed") {
        return messages;
    }
    let terminal = messages
        .iter()
        .rposition(|event| completion_state(tool, std::slice::from_ref(event)) == Some("completed"))
        .unwrap_or(0);
    &messages[terminal..]
}

pub fn require_completed_result(
    metadata: &mut crate::result_metadata::ResultMetadata,
    tool: &str,
    messages: &[Value],
) {
    let state = completion_state(tool, messages).unwrap_or("incomplete");
    if metadata.success && state != "completed" {
        metadata.success = false;
        metadata.error_during_execution = true;
        let (code, message) = terminal_error(state);
        metadata.outcome = state.into();
        metadata.error_type = Some(code);
        metadata.error_message = Some(message);
    }
}

// The completion may precede the acknowledgement. Only the main
// thread and acknowledged turn should trigger the result-close timer.
fn protocol_completion(tool: &str, messages: &[Value]) -> Option<&'static str> {
    match tool {
        "codex" => {
            let turn_id = messages
                .iter()
                .rfind(|m| m["id"] == 3 && m["result"]["turn"].is_object())?["result"]["turn"]
                ["id"]
                .as_str()?;
            let thread_id = messages
                .iter()
                .rfind(|m| m["id"] == 2 && m["result"]["thread"].is_object())?["result"]["thread"]
                ["id"]
                .as_str()?;
            let Some(done) = messages.iter().find(|m| {
                m["method"] == "turn/completed"
                    && m["params"]["threadId"] == thread_id
                    && m["params"]["turn"]["id"] == turn_id
            }) else {
                return Some("incomplete");
            };
            Some(if done["params"]["turn"]["status"] == "completed" {
                "completed"
            } else {
                done["params"]["turn"]["status"]
                    .as_str()
                    .and_then(special)
                    .unwrap_or("failed")
            })
        }
        "pi" => {
            let ack = messages
                .iter()
                .rfind(|m| m["type"] == "response" && m["id"] == "prompt")?;
            if ack["success"] != true {
                return Some("failed");
            }
            if ack["data"]["disposition"] == "handled" {
                return Some("completed");
            }
            let Some(settled) = messages.iter().rfind(|m| m["type"] == "agent_settled") else {
                return Some("incomplete");
            };
            if settled["aborted"] == true {
                return Some("cancelled");
            }
            messages
                .iter()
                .rfind(|m| m["type"] == "agent_end")
                .and_then(|end| completion_state("pi", std::slice::from_ref(end)))
                .or(Some("completed"))
        }
        _ => None,
    }
}
