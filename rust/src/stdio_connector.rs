//! Run one protocol turn on a private subprocess. The executor still owns
//! the process group, deadlines, cancellation and collection of output.
use crate::{codex_mcp_servers_override, tools::codex::map_model_to_id, AgentOptions};
use serde_json::{json, Value};
use std::{collections::HashMap, io, path::Path};
use tokio::io::AsyncWriteExt;
use tokio::process::ChildStdin;

fn sandbox_type(sandbox: &str) -> Option<&'static str> {
    match sandbox {
        "read-only" => Some("readOnly"),
        "workspace-write" => Some("workspaceWrite"),
        "danger-full-access" => Some("dangerFullAccess"),
        _ => None,
    }
}

pub fn connector_args(o: &AgentOptions) -> Result<Vec<String>, String> {
    let launch = &o.launch;
    if launch.gateway.is_some()
        || o.live_input
        || !launch.additional_directories.is_empty()
        || !launch.input_files.is_empty()
        || o.approve_each
        || o.plan_only
    {
        return Err("Stdio connectors do not support gateway, live-input, additional directories, input files, approve-each or plan-only".into());
    }
    if o.extra_args
        .iter()
        .any(|arg| matches!(arg.split('=').next(), Some("--listen" | "--mode")))
    {
        return Err("Native flags cannot override the connector transport".into());
    }
    let mut args = Vec::new();
    match (o.tool.as_str(), o.connector.as_deref()) {
        ("pi", Some("rpc")) => {
            args.extend(["--mode".into(), "rpc".into(), "--no-session".into()]);
            if let Some(model) = &o.model {
                args.extend(["--model".into(), model.clone()]);
            }
            if let Some(system) = &o.system_prompt {
                args.extend(["--system-prompt".into(), system.clone()]);
            }
            args.extend_from_slice(&o.extra_args);
        }
        ("codex", Some("app-server")) => {
            if o.sandbox
                .as_deref()
                .is_some_and(|s| sandbox_type(s).is_none())
            {
                return Err("Unsupported sandbox mode for Codex app-server".into());
            }
            if o.read_only
                && (o.sandbox.as_deref().is_some_and(|s| s != "read-only")
                    || o.approval_mode.as_deref().is_some_and(|s| s != "never"))
            {
                return Err("Read-only requires read-only sandbox and never approval".into());
            }
            args.extend(["app-server".into(), "--listen".into(), "stdio://".into()]);
            args.extend_from_slice(&o.extra_args);
            if let Some(mcp) = &launch.mcp_config {
                let document = crate::notation::mcp_arg(mcp, &o.working_directory)?;
                args.extend(["-c".into(), codex_mcp_servers_override(&document)?]);
            }
            if let Some(web) = launch.web_access {
                let setting = if web { "live" } else { "disabled" };
                args.extend(["-c".into(), format!("web_search=\"{setting}\"")]);
            }
        }
        _ => return Err("Unsupported tool and connector combination".into()),
    }
    Ok(args)
}

#[derive(Default)]
struct Pi {
    accepted: bool,
    settled: bool,
    failed: bool,
}

impl Pi {
    async fn receive(&mut self, event: &Value, stdin: &mut ChildStdin) -> io::Result<Option<bool>> {
        match event["type"].as_str() {
            Some("extension_ui_request")
                if matches!(
                    event["method"].as_str(),
                    Some("confirm" | "select" | "input" | "editor")
                ) =>
            {
                send(
                    stdin,
                    &json!({"type":"extension_ui_response","id":event["id"],"cancelled":true}),
                )
                .await?;
            }
            Some("response") if event["id"] == "prompt" || event["command"] == "parse" => {
                if event["success"] != true {
                    return Ok(Some(false));
                }
                if event["data"]["disposition"] == "handled" {
                    return Ok(Some(true));
                }
                self.accepted = true;
            }
            Some("message_end") if event["message"]["role"] == "assistant" => {
                self.failed = failed_message(&event["message"]);
            }
            Some("agent_end") => {
                if let Some(last) = event["messages"]
                    .as_array()
                    .and_then(|messages| messages.iter().rev().find(|m| m["role"] == "assistant"))
                {
                    self.failed = failed_message(last);
                }
            }
            Some("agent_settled") => {
                self.settled = true;
                self.failed |= event["aborted"] == true;
            }
            _ => {}
        }
        Ok((self.accepted && self.settled).then_some(!self.failed))
    }
}

fn failed_message(message: &Value) -> bool {
    matches!(message["stopReason"].as_str(), Some("error" | "aborted"))
        || message["errorMessage"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
}

struct Codex {
    thread: Value,
    turn: Value,
    pending: u64,
    turn_id: Option<String>,
    early: HashMap<String, bool>,
}

fn decline(id: &Value, method: &str) -> Value {
    match method {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
            json!({"id":id,"result":{"decision":"decline"}})
        }
        "item/permissions/requestApproval" => {
            json!({"id":id,"result":{"permissions":{},"scope":"turn"}})
        }
        _ => json!({"id":id,"error":{"code":-32601,"message":"Client request declined"}}),
    }
}

impl Codex {
    async fn new(o: &AgentOptions, cwd: &Path, prompt: String) -> io::Result<Self> {
        let sandbox = if o.read_only {
            Some("read-only")
        } else {
            o.sandbox.as_deref()
        };
        let approval = if o.read_only {
            Some("never")
        } else {
            o.approval_mode.as_deref()
        };
        let mut thread = json!({
            "cwd":cwd,"model":o.model.as_deref().map(map_model_to_id),
            "sandbox":sandbox,"approvalPolicy":approval,
            "developerInstructions":o.system_prompt,"threadId":o.resume,
        });
        thread
            .as_object_mut()
            .unwrap()
            .retain(|_, value| !value.is_null());
        let mut input = vec![json!({"type":"text","text":prompt})];
        input.extend(
            o.launch
                .attachments
                .iter()
                .map(|image| json!({"type":"localImage","path":cwd.join(image)})),
        );
        let mut turn = json!({"input":input});
        if let Some(effort) = &o.launch.reasoning_effort {
            turn["effort"] = json!(effort);
        }
        if let Some(summary) = &o.launch.reasoning_summary {
            turn["summary"] = json!(summary);
        }
        if let Some(tier) = &o.launch.service_tier {
            turn["serviceTier"] = json!(tier);
        }
        let schema = if let Some(file) = &o.launch.json_schema_file {
            Some(tokio::fs::read_to_string(cwd.join(file)).await?)
        } else {
            o.launch.json_schema.clone()
        };
        if let Some(text) = schema {
            let mut schema = crate::notation::parse(&text).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "Invalid schema document")
            })?;
            schema
                .as_object_mut()
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "jsonSchema must be an object")
                })?
                .remove("$schema");
            turn["outputSchema"] = schema;
        }
        Ok(Self {
            thread,
            turn,
            pending: 1,
            turn_id: None,
            early: HashMap::new(),
        })
    }

    fn valid_thread(&self, result: &Value) -> bool {
        result["thread"]["id"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
            && (self.thread["threadId"].is_null()
                || result["thread"]["id"] == self.thread["threadId"])
            && (self.thread["sandbox"].is_null()
                || self.thread["sandbox"].as_str().and_then(sandbox_type)
                    == result["sandbox"]["type"].as_str())
            && (self.thread["approvalPolicy"].is_null()
                || self.thread["approvalPolicy"] == result["approvalPolicy"])
    }

    fn completion(&mut self, params: &Value) -> Option<bool> {
        let id = params["turn"]["id"].as_str()?;
        if self.turn["threadId"].is_null() || params["threadId"] != self.turn["threadId"] {
            return None;
        }
        let success = params["turn"]["status"] == "completed";
        if let Some(turn) = &self.turn_id {
            return (turn == id).then_some(success);
        }
        // A completion can arrive before the turn/start acknowledgement.
        self.early.insert(id.to_owned(), success);
        None
    }

    async fn receive(&mut self, event: &Value, stdin: &mut ChildStdin) -> io::Result<Option<bool>> {
        if let Some(method) = event["method"].as_str() {
            if !event["id"].is_null() {
                send(stdin, &decline(&event["id"], method)).await?;
            } else if method == "turn/completed" {
                return Ok(self.completion(&event["params"]));
            }
            return Ok(None);
        }
        if event["id"] != self.pending {
            return Ok(None);
        }
        let result = &event["result"];
        if !event["error"].is_null() || result.is_null() {
            return Ok(Some(false));
        }
        match self.pending {
            1 => {
                send(stdin, &json!({"method":"initialized"})).await?;
                let method = if self.thread["threadId"].is_null() {
                    "thread/start"
                } else {
                    "thread/resume"
                };
                send(stdin, &json!({"id":2,"method":method,"params":self.thread})).await?;
            }
            2 => {
                if !self.valid_thread(result) {
                    return Ok(Some(false));
                }
                self.turn["threadId"] = result["thread"]["id"].clone();
                send(
                    stdin,
                    &json!({"id":3,"method":"turn/start","params":self.turn}),
                )
                .await?;
            }
            3 => {
                let Some(id) = result["turn"]["id"].as_str().filter(|id| !id.is_empty()) else {
                    return Ok(Some(false));
                };
                self.turn_id = Some(id.to_owned());
                self.pending = 4;
                return Ok(self.early.remove(id));
            }
            _ => return Ok(None),
        }
        self.pending += 1;
        Ok(None)
    }
}

async fn send(stdin: &mut ChildStdin, event: &Value) -> io::Result<()> {
    let mut data = serde_json::to_vec(event)?;
    data.push(b'\n');
    stdin.write_all(&data).await
}

pub struct Protocol {
    first: Value,
    codex: Option<Codex>,
    pi: Pi,
}

impl Protocol {
    pub(crate) async fn new(o: &AgentOptions) -> io::Result<Self> {
        let cwd = std::path::absolute(&o.working_directory)?;
        let prompt = if let Some(file) = &o.prompt_file {
            tokio::fs::read_to_string(cwd.join(file)).await?
        } else {
            o.prompt.clone().unwrap_or_default()
        };
        let (first, codex) = if o.tool == "pi" {
            (
                json!({"id":"prompt","type":"prompt","message":prompt}),
                None,
            )
        } else {
            (
                json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"agent_commander","version":"1.0.0"}}}),
                Some(Codex::new(o, &cwd, prompt).await?),
            )
        };
        Ok(Self {
            first,
            codex,
            pi: Pi::default(),
        })
    }

    pub(crate) async fn start(&self, stdin: &mut ChildStdin) -> io::Result<()> {
        send(stdin, &self.first).await
    }

    pub(crate) async fn receive(
        &mut self,
        line: &[u8],
        stdin: &mut ChildStdin,
    ) -> io::Result<Option<bool>> {
        let event: Value = serde_json::from_slice(line)?;
        if let Some(codex) = &mut self.codex {
            codex.receive(&event, stdin).await
        } else {
            self.pi.receive(&event, stdin).await
        }
    }
}
