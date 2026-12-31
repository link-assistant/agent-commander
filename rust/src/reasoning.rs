//! Extract only provider-visible assistant blocks, never text embedded in tool output.
use crate::{completion::main_events, AgentResult};
use indexmap::IndexMap;
use serde_json::Value;

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

fn block_trace<'a>(events: impl Iterator<Item = &'a Value>, pi: bool) -> Vec<String> {
    let mut parts = Vec::new();
    let mut pending = String::new();
    for event in events {
        let message = &event["message"];
        let delta = match event["type"].as_str() {
            Some("stream_event") if !pi && event["event"]["delta"]["type"] == "thinking_delta" => {
                &event["event"]["delta"]["thinking"]
            }
            Some("message_update")
                if pi && event["assistantMessageEvent"]["type"] == "thinking_delta" =>
            {
                &event["assistantMessageEvent"]["delta"]
            }
            _ => &Value::Null,
        };
        if let Some(fragment) = delta.as_str() {
            pending.push_str(fragment);
        }
        let assistant = if pi {
            event["type"] == "message_end" && message["role"] == "assistant"
        } else {
            event["type"] == "assistant" && message["role"] != "user"
        };
        if assistant {
            for block in message["content"].as_array().into_iter().flatten() {
                if block["type"] == "thinking" && block["redacted"] != true {
                    if let Some(value) = text(&block["thinking"]) {
                        parts.push(value.to_owned());
                        pending.clear();
                    }
                }
            }
        }
    }
    if !pending.trim().is_empty() {
        parts.push(pending);
    }
    parts
}

#[derive(Default)]
struct ReasoningItem {
    deltas: IndexMap<String, String>,
    completed: Vec<String>,
}

impl ReasoningItem {
    fn finish(&mut self, item: &Value) {
        self.completed = ["text", "summary", "content"]
            .into_iter()
            .flat_map(|key| {
                item[key]
                    .as_array()
                    .map_or_else(|| std::slice::from_ref(&item[key]), Vec::as_slice)
            })
            .filter_map(text)
            .map(str::to_owned)
            .collect();
    }

    fn blocks(self) -> Vec<String> {
        if self.completed.is_empty() {
            self.deltas
                .into_values()
                .filter(|s| !s.trim().is_empty())
                .collect()
        } else {
            self.completed
        }
    }
}

fn codex_trace(events: &[Value], session: Option<&str>) -> Vec<String> {
    let turn = main_events(events).rev().find_map(|event| {
        (event["id"] == 3)
            .then(|| event["result"]["turn"]["id"].as_str())
            .flatten()
    });
    let mut items = IndexMap::<String, ReasoningItem>::new();
    for event in main_events(events) {
        let params = &event["params"];
        let item = if event["type"] == "item.completed" {
            &event["item"]
        } else if session.is_some()
            && params["threadId"].as_str() == session
            && (turn.is_none() || params["turnId"].as_str() == turn)
        {
            match event["method"].as_str() {
                Some("item/completed") => &params["item"],
                Some(method @ ("item/reasoning/summaryTextDelta" | "item/reasoning/textDelta")) => {
                    if let Some(delta) = params["delta"].as_str() {
                        let index = params["summaryIndex"]
                            .as_u64()
                            .or_else(|| params["contentIndex"].as_u64());
                        let entry = items.entry(params["itemId"].to_string()).or_default();
                        entry
                            .deltas
                            .entry(format!("{method}/{index:?}"))
                            .or_default()
                            .push_str(delta);
                    }
                    continue;
                }
                _ => continue,
            }
        } else {
            continue;
        };
        if item["type"] == "reasoning" {
            let id = item
                .get("id")
                .map_or_else(|| items.len().to_string(), Value::to_string);
            items.entry(id).or_default().finish(item);
        }
    }
    items
        .into_values()
        .flat_map(ReasoningItem::blocks)
        .collect()
}

impl AgentResult {
    /// Visible reasoning and summaries in main-turn order, if emitted by the tool.
    pub fn reasoning_content(&self) -> Option<String> {
        let messages = self.parsed_output.as_deref().unwrap_or_default();
        let events = main_events(messages);
        let parts = match self.metadata.tool.as_str() {
            "agent" | "opencode" => events
                .filter(|event| event["type"] == "reasoning")
                .filter_map(|event| text(&event.get("part").unwrap_or(event)["text"]))
                .map(str::to_owned)
                .collect(),
            "codex" => codex_trace(messages, self.metadata.session_id.as_deref()),
            "claude" | "qwen" => block_trace(events, false),
            "pi" => block_trace(events, true),
            _ => return None,
        };
        (!parts.is_empty()).then(|| parts.join("\n"))
    }
}
