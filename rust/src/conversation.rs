//! Shared archive operations with native Rust graph validation and agent execution.
use crate::{agent, AgentOptions};
use link_assistant_conversation::{self as codec, Conversation};
use serde_json::{json, Value};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

async fn run(data: &Value) -> Result<Value, String> {
    let field = |key: &str| data[key].as_str().map(str::to_owned);
    let mut controller = agent(AgentOptions {
        tool: field("tool").unwrap_or_default(),
        working_directory: field("workingDirectory").unwrap_or_default(),
        prompt: field("prompt"),
        executable: field("executable"),
        resume: field("resume"),
        model: field("model"),
        plan_only: data["planOnly"] == true,
        live_input: data["liveInput"] == true,
        skip_default_safety_flags: true,
        json: true,
        ..Default::default()
    })?;
    controller.start(Default::default()).await?;
    let result = controller.stop(Default::default()).await?;
    Ok(json!({
        "sessionId": result.session_id,
        "success": result.metadata.success,
        "output": result.plain_output,
        "events": result.parsed_output,
        "usage": result.usage,
        "exitCode": result.exit_code,
    }))
}

async fn dispatch(mut request: Value) -> Result<Value, String> {
    if matches!(request["op"].as_str(), Some("parse" | "stringify")) {
        return crate::notation::worker_request(&request);
    }
    let data = request["data"].take();
    let argument = request["format"].as_str();
    let format = argument.unwrap_or_default();
    let op = request["op"].as_str().unwrap_or_default();
    match op {
        "run" => return run(&data).await,
        "store" => {
            let path = data["path"]
                .as_str()
                .ok_or("Expected store path")?
                .to_owned();
            let id = data["session"].as_str().map(str::to_owned);
            let tool = format.to_owned();
            let graph = tokio::task::spawn_blocking(move || {
                codec::import_store(&path, &tool, id.as_deref())
            })
            .await
            .map_err(error)??;
            return serde_json::to_value(graph).map_err(error);
        }
        "decode" | "session" => {
            let text = data.as_str().ok_or("Expected archive text")?;
            let graph = match (op, format) {
                ("session", _) => codec::import_jsonl(text, format)?,
                (_, "lino") => codec::decode_lino(text)?,
                (_, "xml") => codec::decode_xml(text)?,
                (_, "yaml") => codec::decode_yaml(text)?,
                _ => return Err("Unknown archive format".into()),
            };
            return serde_json::to_value(graph).map_err(error);
        }
        _ => (),
    }
    let graph: Conversation = serde_json::from_value(data).map_err(error)?;
    Ok(Value::String(match (op, format) {
        ("native", "session") => codec::export_session(&graph)?,
        ("native", _) => codec::export_jsonl(&graph, format)?,
        ("ontology", _) => codec::ontology(&graph)?,
        ("handoff", _) => codec::replay(&graph, argument)?,
        ("encode", "lino") => codec::encode_lino(&graph)?,
        ("encode", "yaml") => codec::encode_yaml(&graph)?,
        ("encode", "xml") => codec::encode_xml(&graph)?,
        _ => {
            graph.validate()?;
            return Ok(Value::Bool(true));
        }
    }))
}

/// Run a conversation-agent operation, returning its output as text.
///
/// Use "-" for native input or "@.EXT" for a portable archive in memory.
/// For example, `conversation(&["export", "codex", "-", "@.lino"], jsonl).await`.
pub async fn conversation(args: &[&str], input: &str) -> Result<String, String> {
    conversation_with_reader(args, input.as_bytes()).await
}

/// Read a transcript or archive only when the operation requests piped input.
pub async fn conversation_with_reader(
    args: &[&str],
    mut input: impl AsyncRead + Unpin,
) -> Result<String, String> {
    let mut child = Command::new(if cfg!(windows) { "python" } else { "python3" })
        .args([
            "-I",
            "-c",
            "import json,sys;exec(json.loads(sys.stdin.buffer.readline()))",
        ])
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(error)?;
    let mut writer = child.stdin.take().ok_or("Missing worker stdin")?;
    let mut lines = BufReader::new(child.stdout.take().ok_or("Missing worker stdout")?).lines();
    let result = async {
        // Avoid platform command-line size limits for the embedded worker.
        let mut reply = serde_json::to_string(include_str!("conversation.py")).map_err(error)?;
        loop {
            reply.push('\n');
            writer.write_all(reply.as_bytes()).await.map_err(error)?;
            let line = lines
                .next_line()
                .await
                .map_err(error)?
                .ok_or("Conversation worker stopped")?;
            let request: Value = serde_json::from_str(&line).map_err(error)?;
            let data = || request["data"].as_str().unwrap_or_default().to_owned();
            match request["op"].as_str() {
                Some("result") => return Ok(data()),
                Some("error") => return Err(data()),
                Some("input") => {
                    let mut text = String::new();
                    input.read_to_string(&mut text).await.map_err(error)?;
                    reply = serde_json::to_string(&text).map_err(error)?;
                }
                _ => {
                    reply = match dispatch(request).await {
                        Ok(value) => json!({"value":value}),
                        Err(message) => json!({"error":message}),
                    }
                    .to_string();
                }
            }
        }
    }
    .await;
    drop(writer);
    child.wait().await.map_err(error)?;
    result
}
