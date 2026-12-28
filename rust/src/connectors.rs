//! Opt-in connections to persistent and remote agents.
//!
//! The shared `agent-connector` executable implements the same framed protocol as
//! `start-agent --connector-stdio`. Existing launch APIs never start this helper.
//! Use [`ConnectorRegistry::new`] to pin an executable or register a custom one.
//! All options, prompts and replies travel over stdin. No implicit retries.

use crate::notation::{parse, stringify_line};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    env,
    ffi::OsString,
    path::PathBuf,
    process::Stdio,
    time::Duration,
};
use thiserror::Error;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::timeout,
};

/// Errors preserve the connector's diagnostic category and sanitized message.
#[derive(Debug, Error)]
pub enum ConnectorError {
    /// Failed to launch or communicate with the connector host.
    #[error("Connector I/O failed: {0}")]
    Io(#[from] std::io::Error),
    /// A malformed frame was received.
    #[error("Malformed connector frame: {0}")]
    Json(#[from] serde_json::Error),
    /// No response before the configured deadline.
    #[error("Connector timed out. Delivery may be unconfirmed.")]
    Timeout,
    /// Error from a connector or the host protocol.
    #[error("{code}: {message}")]
    Diagnostic {
        /// Machine-readable error category.
        code: String,
        /// Explanation without credentials.
        message: String,
    },
}

type Result<T> = std::result::Result<T, ConnectorError>;

fn invalid(message: &str) -> ConnectorError {
    ConnectorError::Diagnostic {
        code: "protocol".into(),
        message: message.into(),
    }
}

fn diagnostic(value: &Value) -> ConnectorError {
    ConnectorError::Diagnostic {
        code: value["code"].as_str().unwrap_or("protocol").into(),
        message: value["message"]
            .as_str()
            .unwrap_or("Invalid error frame")
            .into(),
    }
}

#[derive(Clone)]
struct Host {
    program: OsString,
    script: Option<OsString>,
}

impl Host {
    fn installed() -> Self {
        if let Some(path) = env::var_os("AGENT_COMMANDER_CONNECTOR") {
            return Self::program(path);
        }
        // Source-tree development and tests use the adjacent JS package.
        let script =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../js/bin/agent-connector.mjs");
        if cfg!(debug_assertions) && script.is_file() {
            return Self {
                program: "node".into(),
                script: Some(script.into_os_string()),
            };
        }
        Self::program("agent-connector".into())
    }

    fn program(program: OsString) -> Self {
        Self {
            program,
            script: None,
        }
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.program);
        if let Some(script) = &self.script {
            command.arg(script);
        }
        command
    }
}

/// Per-client registry. A custom bridge receives the same line-framed controls as the built-in
/// host and can be implemented in any language. Registration is always explicit.
pub struct ConnectorRegistry {
    host: Host,
    custom: HashMap<(String, String), Host>,
}

impl Default for ConnectorRegistry {
    fn default() -> Self {
        Self {
            host: Host::installed(),
            custom: HashMap::new(),
        }
    }
}

impl ConnectorRegistry {
    /// Use a specific host executable instead of the installed npm binary.
    pub fn new(program: impl Into<OsString>) -> Self {
        Self {
            host: Host::program(program.into()),
            custom: HashMap::new(),
        }
    }

    /// Route the exact tool and adapter pair to a trusted executable.
    pub fn register(&mut self, tool: &str, connector: &str, program: impl Into<OsString>) {
        self.custom.insert(
            (tool.into(), connector.into()),
            Host::program(program.into()),
        );
    }

    fn select(&self, options: &Value) -> &Host {
        let pair = (
            options["tool"].as_str().unwrap_or_default().into(),
            options["connector"].as_str().unwrap_or_default().into(),
        );
        self.custom.get(&pair).unwrap_or(&self.host)
    }

    /// Enumerate built-in routes and registered extensions without a tool launch.
    pub async fn list(&self) -> Result<Value> {
        let mut entries = Connection::query(&self.host, json!({"listConnectors":true})).await?;
        let rows = entries
            .as_array_mut()
            .ok_or_else(|| invalid("Expected connector list"))?;
        for (tool, id) in self.custom.keys() {
            rows.retain(|row| row["tool"] != *tool || row["id"] != *id);
            rows.push(json!({"tool":tool,"id":id,"custom":true}));
        }
        Ok(entries)
    }

    /// Probe one installed version or configured endpoint without sending input.
    pub async fn probe(&self, mut options: Value) -> Result<Value> {
        options
            .as_object_mut()
            .ok_or_else(|| invalid("Expected connector options"))?
            .insert("probeConnector".into(), true.into());
        Connection::query(self.select(&options), options).await
    }

    /// Open a connection, negotiating a new or resumed session without prompting.
    pub async fn connect(&self, options: Value) -> Result<Connection> {
        let mut connection = Connection::spawn(self.select(&options), &options).await?;
        loop {
            let frame = connection.receive().await?;
            match frame["type"].as_str() {
                Some("ready") => {
                    connection.info = frame["info"].clone();
                    connection.session_id = frame["sessionId"].as_str().map(String::from);
                    return Ok(connection);
                }
                Some("event") => connection.enqueue(frame["event"].clone())?,
                _ => return Err(invalid("Expected connector ready message")),
            }
        }
    }
}

/// Live connection to one agent. Drop closes the host's input. For deterministic
/// resource cleanup, use [`Connection::close`] and await process exit.
pub struct Connection {
    /// Selected route and negotiated capabilities.
    pub info: Value,
    /// Last observed session/thread identifier.
    pub session_id: Option<String>,
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    events: VecDeque<Value>,
    counter: u64,
    json: bool,
    deadline: Duration,
}

impl Connection {
    async fn spawn(host: &Host, options: &Value) -> Result<Self> {
        let mut child = host.command()
            .arg("--bridge")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|err| {
                if err.kind() == std::io::ErrorKind::NotFound {
                    ConnectorError::Diagnostic {
                        code: "dependency".into(),
                        message: "Install the agent-commander npm package or set AGENT_COMMANDER_CONNECTOR to the agent-connector executable".into(),
                    }
                } else {
                    err.into()
                }
            })?;
        let mut connection = Self {
            input: child
                .stdin
                .take()
                .ok_or_else(|| invalid("Missing host stdin"))?,
            output: BufReader::new(
                child
                    .stdout
                    .take()
                    .ok_or_else(|| invalid("Missing host stdout"))?,
            ),
            child,
            info: Value::Null,
            session_id: None,
            counter: 0,
            json: options["json"] == true,
            events: VecDeque::new(),
            deadline: Duration::from_millis(
                options["timeoutMs"]
                    .as_u64()
                    .unwrap_or(120_000)
                    .saturating_add(2000),
            ),
        };
        connection.write(options).await?;
        Ok(connection)
    }

    async fn query(host: &Host, options: Value) -> Result<Value> {
        let mut conn = Self::spawn(host, &options).await?;
        let result = conn.receive().await?;
        conn.finish().await?;
        Ok(result)
    }

    async fn write(&mut self, frame: &Value) -> Result<()> {
        let mut line = if self.json {
            serde_json::to_vec(frame)?
        } else {
            stringify_line(frame)
                .map_err(|_| invalid("Cannot encode connector frame as LiNo"))?
                .into_bytes()
        };
        line.push(b'\n');
        timeout(self.deadline, self.input.write_all(&line))
            .await
            .map_err(|_| ConnectorError::Timeout)??;
        Ok(())
    }

    async fn receive(&mut self) -> Result<Value> {
        let mut frame = Vec::new();
        let mut reader = (&mut self.output).take(16 * 1024 * 1024);
        timeout(self.deadline, reader.read_until(b'\n', &mut frame))
            .await
            .map_err(|_| ConnectorError::Timeout)??;
        if frame.last() != Some(&b'\n') {
            return Err(invalid(
                "Connector EOF or oversized frame. Delivery is unconfirmed.",
            ));
        }
        let text = std::str::from_utf8(&frame).map_err(|_| invalid("Non-UTF-8 connector frame"))?;
        let message = parse(text.trim_end())
            .map_err(|_| invalid("Malformed LiNo or JSON connector frame"))?;
        if message["type"] == "failure" {
            return Err(diagnostic(&message));
        }
        Ok(message)
    }

    fn remember(&mut self, event: &Value) {
        if let Some(session_id) = event["sessionId"].as_str() {
            self.session_id = Some(session_id.into());
        }
    }

    fn enqueue(&mut self, event: Value) -> Result<()> {
        if self.events.len() >= 4096 {
            return Err(invalid("Too many events waiting for next_event()"));
        }
        self.remember(&event);
        self.events.push_back(event);
        Ok(())
    }

    /// Read a normalized event, including its native envelope when supplied.
    pub async fn next_event(&mut self) -> Result<Value> {
        if let Some(event) = self.events.pop_front() {
            return Ok(event);
        }
        let frame = self.receive().await?;
        if frame["type"] != "event" {
            return Err(invalid("Expected event"));
        }
        self.remember(&frame["event"]);
        Ok(frame["event"].clone())
    }

    /// Send a control frame and collect its receipt, buffering interleaved events.
    /// Use for native attachment objects and explicit steering turn IDs.
    pub async fn request(&mut self, mut frame: Value) -> Result<Value> {
        self.counter += 1;
        frame
            .as_object_mut()
            .ok_or_else(|| invalid("Expected a request object"))?
            .insert("id".into(), self.counter.into());
        self.write(&frame).await?;
        loop {
            let response = self.receive().await?;
            if response["type"] == "event" {
                self.enqueue(response["event"].clone())?;
            } else if response["type"] == "response" && response["id"] == self.counter {
                if let Some(error) = response.get("error") {
                    return Err(diagnostic(error));
                }
                self.remember(&response["result"]);
                return Ok(response["result"].clone());
            } else {
                return Err(invalid("Unexpected connector response ID"));
            }
        }
    }

    /// Send text or structured content as a prompt, queued follow-up or steering input.
    pub async fn send_message(&mut self, content: impl Into<Value>, mode: &str) -> Result<Value> {
        self.request(json!({"op":mode,"content":content.into()}))
            .await
    }

    /// Answer a native approval or question request by ID.
    pub async fn reply(&mut self, id: Value, response: Value) -> Result<Value> {
        self.request(json!({"op":"reply","requestId":id,"response":response}))
            .await
    }

    /// Ask the agent to interrupt the active turn.
    pub async fn interrupt(&mut self) -> Result<Value> {
        self.request(json!({"op":"interrupt"})).await
    }

    /// End prompt input while allowing pending work to complete.
    pub async fn end_input(&mut self) -> Result<Value> {
        self.request(json!({"op":"endInput"})).await
    }

    async fn finish(&mut self) -> Result<()> {
        self.input.shutdown().await?;
        if let Ok(result) = timeout(Duration::from_secs(5), self.child.wait()).await {
            result?;
            Ok(())
        } else {
            self.child.kill().await?;
            Err(ConnectorError::Timeout)
        }
    }

    async fn shutdown(mut self, op: &str) -> Result<Value> {
        let result = self.request(json!({"op":op})).await;
        self.finish().await?;
        result
    }

    /// Disconnect and terminate only resources owned by this connection.
    pub async fn close(self) -> Result<Value> {
        self.shutdown("close").await
    }

    /// Disconnect from a shared server without interrupting the turn.
    pub async fn detach(self) -> Result<Value> {
        self.shutdown("detach").await
    }

    /// Finish the current work and release the connection.
    pub async fn stop(self) -> Result<Value> {
        self.shutdown("stop").await
    }

    /// Interrupt when supported and release the connection.
    pub async fn cancel(self) -> Result<Value> {
        self.shutdown("cancel").await
    }
}

/// Dispatch only explicitly selected connectors. Keep the original CLI path for all other runs.
pub fn run_connector_cli(args: &[String]) -> Option<i32> {
    if !args.iter().enumerate().any(|(index, arg)| {
        let name = arg.split('=').next().unwrap_or_default();
        if name == "--connector"
            && (arg == "--connector=cli"
                || arg == "--connector" && args.get(index + 1).is_some_and(|s| s == "cli"))
        {
            return false;
        }
        matches!(
            name,
            "--connector"
                | "--connector-config"
                | "--connector-stdio"
                | "--probe-connector"
                | "--list-connectors"
        ) && (index == 0 || !matches!(args[index - 1].as_str(), "--tool-arg" | "--docker-arg"))
    }) {
        return None;
    }
    Some(run_configured_connector_cli(args))
}

/// Delegate a connector selected through the user's configuration to the shared host.
pub fn run_configured_connector_cli(args: &[String]) -> i32 {
    let mut command = Host::installed().command();
    command.args(args);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = command.as_std_mut().exec();
        eprintln!("Cannot start agent-connector. Install the agent-commander npm package or set AGENT_COMMANDER_CONNECTOR ({err})");
        1
    }
    #[cfg(not(unix))]
    {
        match command.as_std_mut().status() {
            Ok(status) => status.code().unwrap_or(1),
            Err(err) => {
                eprintln!("Cannot start agent-connector ({err})");
                1
            }
        }
    }
}
