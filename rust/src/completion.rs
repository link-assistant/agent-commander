//! Native terminal events, independent of process exit status.
use serde_json::Value;
pub fn completion_state(tool: &str, messages: &[Value]) -> Option<&'static str> {
    let mut state = None;
    for event in messages {
        if event
            .get("parent_tool_use_id")
            .is_some_and(|id| !id.is_null())
        {
            continue;
        }
        let kind = event["type"].as_str().unwrap_or("");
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
                    state = Some(if matches!(reason, Some("error" | "aborted")) {
                        "failed"
                    } else {
                        "completed"
                    });
                }
                "agent_settled" if event["aborted"] == true => state = Some("failed"),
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
    if metadata.success && completion_state(tool, messages) != Some("completed") {
        metadata.success = false;
        metadata.error_during_execution = true;
        metadata.error_type = Some("incomplete_stream".into());
        metadata.error_message = Some("Process exited before the native completion event".into());
    }
}
