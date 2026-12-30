//! Publish only process identity and native session/turn metadata while a pipe is open.
use crate::streaming::{JsonRecordEvent, JsonRecordScanner};
use serde_json::{json, Value};
use std::path::PathBuf;

#[cfg(target_os = "linux")]
fn identity(pid: u32) -> Option<Value> {
    let fields = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let start = fields.rsplit_once(')')?.1.split_whitespace().nth(19)?;
    let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    Some(json!({"start":start, "boot":boot.trim()}))
}

#[cfg(target_os = "macos")]
fn identity(pid: u32) -> Option<Value> {
    let output = std::process::Command::new("python3")
        .args(["-I", "-c", include_str!("monitor_os.py"), &pid.to_string()])
        .output()
        .ok()?;
    serde_json::from_slice(&output.stdout).ok()
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
const fn identity(_: u32) -> Option<Value> {
    None
}

pub fn journal(mut data: Value, kind: &str) {
    use std::io::Write;
    use std::process::{Command, Stdio};
    if std::env::var_os("AGENT_COMMANDER_HISTORY").is_none() {
        return;
    }
    data["kind"] = json!(kind);
    if kind == "spawn" {
        let pid = std::process::id();
        if let Some(mut parent) = identity(pid) {
            parent["pid"] = json!(pid);
            data["launcher"] = parent;
        }
    }
    if let Ok(mut worker) = Command::new("python3")
        .args([
            "-I",
            "-c",
            include_str!("monitor_timeline.py"),
            "--publish-launch",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        if let Some(mut stdin) = worker.stdin.take() {
            let _ = stdin.write_all(data.to_string().as_bytes());
        }
        let _ = worker.wait();
    }
}

pub struct Record {
    path: PathBuf,
    data: Value,
    scanner: JsonRecordScanner,
    attempt: Option<String>,
    turn: Option<String>,
}

impl Record {
    pub(crate) fn new(pid: Option<u32>, tool: Option<&str>) -> Option<Self> {
        let tool = tool?;
        let pid = pid?;
        let mut data = identity(pid)?;
        data["tool"] = json!(tool);
        data["pid"] = json!(pid);
        let dir = PathBuf::from(std::env::var_os("HOME")?).join(".agent-commander/monitor");
        let path = dir.join(format!("{pid}-{}-rust.json", std::process::id()));
        Some(Self {
            path,
            data,
            scanner: JsonRecordScanner::new(),
            attempt: None,
            turn: None,
        })
    }

    pub(crate) fn launch(&self) -> Value {
        journal(self.data.clone(), "spawn");
        self.data.clone()
    }

    pub(crate) fn write(&mut self, bytes: &[u8]) {
        for event in self.scanner.write(&String::from_utf8_lossy(bytes)) {
            if let JsonRecordEvent::Json { value, .. } = event {
                self.observe(&value);
            }
        }
    }

    fn current(&mut self, frame: &Value) -> bool {
        if crate::completion::child_event(frame) {
            return false;
        }
        if let Some(id) = frame["attemptId"].as_str() {
            if crate::completion::starts_attempt(frame) && self.attempt.as_deref() != Some(id) {
                self.attempt = Some(id.to_owned());
                self.turn = None;
            }
            if self.attempt.as_deref().is_some_and(|active| active != id) {
                return false;
            }
        }
        if frame["type"] == "turn.started" {
            self.turn = frame["turn_id"].as_str().map(str::to_owned);
        }
        self.turn.is_none()
            || frame["turn_id"].is_null()
            || frame["turn_id"].as_str() == self.turn.as_deref()
    }

    fn observe(&mut self, frame: &Value) {
        if !self.current(frame) {
            return;
        }
        let field = |keys: &[&str]| {
            keys.iter()
                .find_map(|key| frame.pointer(key).and_then(Value::as_str))
        };
        let thread = field(&[
            "/thread_id",
            "/threadId",
            "/result/thread/id",
            "/params/threadId",
            "/params/thread/id",
        ]);
        let session = field(&[
            "/session_id",
            "/sessionID",
            "/sessionId",
            "/result/thread/sessionId",
            "/params/sessionId",
            "/conversation_id",
            "/result/conversation_id",
            "/data/session_id",
        ])
        .or_else(|| {
            (frame["type"] == "session" && self.data["tool"] != "codex")
                .then(|| frame["id"].as_str())
                .flatten()
        });
        let turn = field(&[
            "/turn_id",
            "/turnId",
            "/params/turn/id",
            "/params/turnId",
            "/result/turn/id",
        ]);
        if [thread, session, turn].into_iter().flatten().any(|s| {
            s.is_empty()
                || s.len() > 128
                || !s
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        }) {
            return;
        }
        let changed = thread.is_some_and(|id| self.data["threadId"] != id)
            || session.is_some_and(|id| {
                self.data["sessionId"].is_string() && self.data["sessionId"] != id
            });
        let mut next = self.data.clone();
        if changed {
            for key in ["sessionId", "threadId", "turnId", "activity"] {
                next.as_object_mut().unwrap().remove(key);
            }
        }
        for (key, value) in [
            ("sessionId", session),
            ("threadId", thread),
            ("turnId", turn),
        ] {
            if let Some(value) = value {
                next[key] = json!(value);
            }
        }
        if !next["sessionId"].is_string() && !next["threadId"].is_string() {
            return;
        }
        let kind = frame["method"]
            .as_str()
            .or_else(|| frame["type"].as_str())
            .or_else(|| frame["event"].as_str());
        let activity = match kind {
            Some(
                "turn/started" | "turn.started" | "turn_start" | "agent_start" | "message_start"
                | "turn" | "tool" | "partial" | "step_start",
            ) => "active",
            Some(
                "turn/completed" | "turn.completed" | "turn.failed" | "agent_end" | "complete"
                | "idle" | "session_idle",
            ) => "idle",
            Some("result")
                if frame["parent_tool_use_id"].is_null() && self.data["tool"] != "agent" =>
            {
                "idle"
            }
            _ => next["activity"].as_str().unwrap_or("observed"),
        };
        if activity != "active" {
            let activity = json!(activity);
            next.as_object_mut().unwrap().remove("turnId");
            next["activity"] = activity;
        } else {
            next["activity"] = json!("active");
        }
        next["schema"] = json!(2);
        if self.data == next {
            return;
        }
        journal(next.clone(), "turn");
        self.data = next;
        #[cfg(unix)]
        let _ = self.publish();
    }

    #[cfg(unix)]
    fn publish(&self) -> std::io::Result<()> {
        use std::io::Write;
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        if let Some(dir) = self.path.parent() {
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)?;
        }
        let tmp = self.path.with_extension("tmp");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(&serde_json::to_vec(&self.data)?)?;
        std::fs::rename(tmp, &self.path)
    }
}

impl Drop for Record {
    fn drop(&mut self) {
        if self.data["sessionId"].is_string() || self.data["threadId"].is_string() {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use super::*;

    #[test]
    fn publish_only_emitted_metadata_until_pipe_closes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("entry.json");
        let mut record = Record::new(Some(std::process::id()), Some("codex")).unwrap();
        record.path = path.clone();
        record.write(br#"{"type":"thread.started","thread_"#);
        record.write(br#"id":"thread123","prompt":"private"}{"type":"turn.started"}"#);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("private"));
        let data: Value = serde_json::from_str(&text).unwrap();
        assert!(data["sessionId"].is_null());
        assert_eq!(data["threadId"], "thread123");
        record.write(br#"{"thread_id":"guardian","session_id":"canonical","type":"turn.started","turn_id":"turn123"}"#);
        record.write(
            br#"{"thread_id":"child","type":"turn.started","subagentId":"sub","turn_id":"other"}"#,
        );
        record.write(br#"{"type":"turn.failed","turn_id":"other"}"#);
        let guardian: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(guardian["sessionId"], "canonical");
        assert_eq!(guardian["threadId"], "guardian");
        assert_eq!(guardian["turnId"], "turn123");
        assert_eq!(data["activity"], "active");
        assert!(data["start"].is_string());
        drop(record);
        assert!(!path.exists());
    }
}
