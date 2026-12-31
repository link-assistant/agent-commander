//! Extract only provider-visible assistant blocks, never text embedded in tool output.
use crate::{completion::main_events, AgentResult};
use indexmap::IndexMap;
use serde_json::Value;

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

fn thinking_blocks(message: &Value) -> impl Iterator<Item = &str> {
    message["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "thinking" && block["redacted"] != true)
        .filter_map(|block| text(&block["thinking"]))
}

fn block_trace<'a>(events: impl Iterator<Item = &'a Value>, pi: bool) -> Vec<String> {
    let mut parts = Vec::new();
    let mut pending = String::new();
    let mut end = None;
    for event in events {
        if pi && event["type"] == "agent_end" {
            end = event["messages"].as_array();
        }
        let start = if pi {
            event["type"] == "message_start"
        } else {
            event["type"] == "stream_event" && event["event"]["type"] == "message_start"
        };
        if start && !pending.trim().is_empty() {
            parts.push(std::mem::take(&mut pending));
        }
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
            for block in thinking_blocks(message) {
                parts.push(block.to_owned());
                pending.clear();
            }
        }
    }
    if parts.is_empty() {
        parts.extend(
            end.into_iter()
                .flatten()
                .filter(|message| message["role"] == "assistant")
                .flat_map(thinking_blocks)
                .map(str::to_owned),
        );
        if !parts.is_empty() {
            return parts;
        }
    }
    if !pending.trim().is_empty() {
        parts.push(pending);
    }
    parts
}

#[derive(Default)]
struct ReasoningItem {
    // A completed summary may omit streamed content, or vice versa.
    blocks: IndexMap<(&'static str, u64), String>,
}

impl ReasoningItem {
    fn snapshot(&mut self, item: &Value) {
        for key in ["text", "summary", "content"] {
            let values = item[key]
                .as_array()
                .map_or_else(|| std::slice::from_ref(&item[key]), Vec::as_slice);
            for (index, value) in values.iter().enumerate() {
                if let Some(value) = text(value) {
                    self.blocks.insert((key, index as u64), value.to_owned());
                }
            }
        }
    }

    fn delta(&mut self, method: &str, params: &Value) {
        let key = if method == "item/reasoning/summaryTextDelta" {
            (
                "summary",
                params["summaryIndex"].as_u64().unwrap_or_default(),
            )
        } else {
            (
                "content",
                params["contentIndex"].as_u64().unwrap_or_default(),
            )
        };
        if let Some(delta) = params["delta"].as_str() {
            self.blocks.entry(key).or_default().push_str(delta);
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
        let item = if event["type"] == "item.completed"
            || (event["item"]["id"].is_string()
                && matches!(
                    event["type"].as_str(),
                    Some("item.started" | "item.updated")
                )) {
            &event["item"]
        } else if session.is_some()
            && params["threadId"].as_str() == session
            && (turn.is_none() || params["turnId"].as_str() == turn)
        {
            match event["method"].as_str() {
                Some("item/completed") => &params["item"],
                Some(method @ ("item/reasoning/summaryTextDelta" | "item/reasoning/textDelta")) => {
                    items
                        .entry(params["itemId"].to_string())
                        .or_default()
                        .delta(method, params);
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
            items.entry(id).or_default().snapshot(item);
        }
    }
    items
        .into_values()
        .flat_map(|item| item.blocks.into_values())
        .filter(|value| !value.trim().is_empty())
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
