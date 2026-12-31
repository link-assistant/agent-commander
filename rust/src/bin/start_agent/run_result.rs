//! Single-response mode. Only inspect native envelopes, never nested tool output.
use agent_commander::AgentResult;
use indexmap::IndexMap;
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Default)]
struct Activity {
    content: String,
    calls: IndexMap<String, Value>,
    results: HashMap<String, Value>,
}

fn first<'a>(object: &'a Value, keys: &[&str]) -> &'a Value {
    keys.iter()
        .map(|key| &object[*key])
        .find(|v| !v.is_null())
        .unwrap_or(&Value::Null)
}

impl Activity {
    fn call(&mut self, id: &Value, name: &Value, input: &Value) -> String {
        let Some(name) = name.as_str().filter(|s| !s.is_empty()) else {
            return String::new();
        };
        let id = id
            .as_str()
            .filter(|s| !s.is_empty())
            .map_or_else(|| format!("call_{}", self.calls.len() + 1), str::to_owned);
        if input.is_null() && self.calls.contains_key(&id) {
            return id;
        }
        let args = if input.is_null() {
            "{}".to_owned()
        } else {
            input.to_string()
        };
        self.calls.insert(
            id.clone(),
            json!({
                "id": id, "type": "function", "function": {"name": name, "arguments": args}
            }),
        );
        id
    }

    fn result(&mut self, id: &str, output: &Value, failed: bool) {
        if !id.is_empty() {
            self.results.insert(
                id.to_owned(),
                json!({
                    "tool_call_id": id, "output": output,
                    "status": if failed { "error" } else { "completed" }
                }),
            );
        }
    }

    fn step(&mut self, event: &Value) {
        let part = event.get("part").unwrap_or(event);
        match event["type"].as_str() {
            Some("step_start") => self.content.clear(),
            Some("text") => self
                .content
                .push_str(part["text"].as_str().unwrap_or_default()),
            Some("tool_use") => {
                let state = part.get("state").unwrap_or(part);
                let id = self.call(
                    first(part, &["callID", "id"]),
                    first(part, &["tool", "name"]),
                    &state["input"],
                );
                if state["status"] == "error" || !state["error"].is_null() {
                    self.result(&id, first(state, &["error", "output"]), true);
                } else if state["status"] == "completed" || state.get("output").is_some() {
                    self.result(&id, &state["output"], false);
                }
            }
            _ => {}
        }
    }

    fn codex(&mut self, event: &Value) {
        let complete = event["type"] == "item.completed";
        if !complete && event["type"] != "item.started" {
            return;
        }
        let item = &event["item"];
        let failed = item["status"] == "failed" || !item["error"].is_null();
        let id = &item["id"];
        match item["type"].as_str() {
            Some("agent_message") => {
                self.content = item["text"].as_str().unwrap_or_default().into();
            }
            Some("command_execution") => {
                let input = item
                    .get("command")
                    .map_or(Value::Null, |cmd| json!({"command":cmd}));
                let key = self.call(id, &json!("shell"), &input);
                if complete {
                    self.result(
                        &key,
                        &item["aggregated_output"],
                        failed || item["exit_code"].as_i64().is_some_and(|c| c != 0),
                    );
                }
            }
            Some("mcp_tool_call") => {
                let key = self.call(id, &item["tool"], &item["arguments"]);
                if complete {
                    self.result(&key, first(item, &["error", "result"]), failed);
                }
            }
            Some("file_change" | "web_search" | "collab_tool_call") => {
                let input = match item["type"].as_str() {
                    Some("file_change") => &item["changes"],
                    Some("web_search") if !item["action"].is_null() => &item["action"],
                    Some("web_search") => &json!({"query": item["query"]}),
                    _ => &json!({"prompt": item["prompt"]}),
                };
                let key = self.call(id, first(item, &["tool", "type"]), input);
                if complete {
                    self.result(&key, item, failed);
                }
            }
            _ => {}
        }
    }

    fn app_server(&mut self, event: &Value, session_id: Option<&str>) {
        let params = &event["params"];
        if params["threadId"].as_str() != session_id {
            return;
        }
        let kind = match event["method"].as_str() {
            Some("item/started") => "item.started",
            Some("item/completed") => "item.completed",
            _ => return,
        };
        let mut item = params["item"].clone();
        let name = match item["type"].as_str() {
            Some("agentMessage") => "agent_message",
            Some("commandExecution") => "command_execution",
            Some("mcpToolCall") => "mcp_tool_call",
            Some("fileChange") => "file_change",
            Some("webSearch") => "web_search",
            Some("collabToolCall") => "collab_tool_call",
            _ => return,
        };
        item["type"] = json!(name);
        item["aggregated_output"] = item["aggregatedOutput"].take();
        item["exit_code"] = item["exitCode"].take();
        self.codex(&json!({"type":kind,"item":item}));
    }

    fn pi(&mut self, event: &Value) {
        match event["type"].as_str() {
            Some("message_end") if event["message"]["role"] == "assistant" => {
                self.blocks(&json!({"type":"assistant","message":event["message"]}));
            }
            Some("tool_execution_start") => {
                self.call(&event["toolCallId"], &event["toolName"], &event["args"]);
            }
            Some("tool_execution_end") => {
                self.result(
                    event["toolCallId"].as_str().unwrap_or_default(),
                    &event["result"],
                    event["isError"] == true,
                );
            }
            _ => self.chat(event),
        }
    }

    fn chat(&mut self, event: &Value) {
        match event["type"].as_str() {
            Some("tool_use") => {
                self.call(&event["tool_id"], &event["tool_name"], &event["parameters"]);
            }
            Some("tool_result") => self.result(
                event["tool_id"].as_str().unwrap_or_default(),
                first(event, &["output", "error"]),
                event["status"] == "error",
            ),
            Some("message") if event["role"] == "assistant" => self
                .content
                .push_str(event["content"].as_str().unwrap_or_default()),
            Some("assistant" | "user") => self.blocks(event),
            _ if event["parent_tool_use_id"].is_null()
                && (event["type"] == "result" || event["stats"].is_object()) =>
            {
                if let Some(text) = first(event, &["result", "response"]).as_str() {
                    self.content = text.into();
                }
            }
            _ => {}
        }
    }

    fn blocks(&mut self, event: &Value) {
        let Some(blocks) = event["message"]["content"].as_array() else {
            return;
        };
        let mut text = String::new();
        for block in blocks {
            match block["type"].as_str() {
                Some("tool_use") if event["type"] == "assistant" => {
                    self.call(&block["id"], &block["name"], &block["input"]);
                }
                Some("tool_result") => self.result(
                    block["tool_use_id"].as_str().unwrap_or_default(),
                    &block["content"],
                    block["is_error"] == true,
                ),
                Some("text") => text.push_str(block["text"].as_str().unwrap_or_default()),
                _ => {}
            }
        }
        if event["type"] == "assistant" && event["parent_tool_use_id"].is_null() {
            self.content = text;
        }
    }

    fn antigravity(&mut self, event: &Value) {
        let step = &event["step_update"];
        let tool = &step["tool_info"];
        if tool.is_object() && matches!(step["state"].as_str(), Some("DONE" | "ERROR")) {
            let id = self.call(
                &tool["id"],
                &tool["name"],
                first(tool, &["input", "arguments"]),
            );
            self.result(
                &id,
                first(tool, &["output", "result", "error"]),
                step["state"] == "ERROR",
            );
        } else if step["step_type"] == "agent_response" {
            self.content
                .push_str(step["text_delta"].as_str().unwrap_or_default());
        }
        if let Some(text) = event["result"]["response"]
            .as_str()
            .or_else(|| event["response"].as_str())
        {
            self.content = text.into();
        }
    }
}

pub fn response(result: &AgentResult) -> Value {
    let mut activity = Activity::default();
    let metadata = &result.metadata;
    for event in agent_commander::completion::main_events(
        result.parsed_output.as_deref().unwrap_or_default(),
    ) {
        match metadata.tool.as_str() {
            "opencode" | "agent" => activity.step(event),
            "codex" if event["method"].is_string() => {
                activity.app_server(event, metadata.session_id.as_deref());
            }
            "codex" => activity.codex(event),
            "pi" => activity.pi(event),
            "agy" | "antigravity" => activity.antigravity(event),
            _ => activity.chat(event),
        }
    }
    let results: Vec<_> = activity
        .calls
        .keys()
        .map(|id| {
            activity.results.remove(id).unwrap_or_else(
                || json!({"tool_call_id": id, "status": "unavailable", "output": null}),
            )
        })
        .collect();
    let work =
        !activity.content.trim().is_empty() || results.iter().any(|r| r["status"] == "completed");
    let success = metadata.success && work;
    let mut message = json!({
        "role": "assistant", "content": activity.content,
        "tool_calls": activity.calls.into_values().collect::<Vec<_>>()
    });
    if let Some(reasoning) = result.reasoning_content() {
        message["reasoning_content"] = Value::String(reasoning);
    }
    json!({
        "success": success,
        "status": if !metadata.success { "failed" } else if success { "settled" } else { "no_work" },
        "outcome": if metadata.success && !work { "no-work" } else { metadata.outcome.as_str() },
        "tool": metadata.tool,
        "stage": metadata.stage,
        "attempt_id": metadata.attempt_id,
        "terminal_event": metadata.terminal_event,
        "exit_code": metadata.exit_code,
        "signal": metadata.signal,
        "error_message": metadata.error_message,
        "usage": metadata.stream_token_usage,
        "accounting": metadata.accounting,
        "session_id": metadata.session_id,
        "error_type": metadata.error_type,
        "choices": [{
            "index": 0, "finish_reason": success.then_some("stop"),
            "message": message,
        }],
        "tool_results": results
    })
}
