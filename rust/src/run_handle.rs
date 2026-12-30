//! A restart-safe control channel owned by the actual child supervisor.
use serde_json::Value;
use std::{
    io::{self, Write},
    process::{Command, Stdio},
};

const WORKER: &str = concat!(
    include_str!("monitor_os.py"),
    "\n",
    include_str!("monitor_timeline.py"),
    "\n",
    include_str!("run_handle.py")
);

/// Start or control an explicitly owned CLI child. Requires Python on macOS or Linux.
///
/// # Errors
/// Returns an error on unavailable capabilities, stale or unverified handles.
pub fn durable_run(request: &Value) -> io::Result<Value> {
    let mut worker = Command::new("python3")
        .args([
            "-I",
            "-c",
            &format!("import sys;exec(sys.stdin.buffer.read({}))", WORKER.len()),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    if let Some(mut stream) = worker.stdin.take() {
        stream.write_all(WORKER.as_bytes())?;
        serde_json::to_writer(stream, request)?;
    }
    let result = worker.wait_with_output()?;
    if !result.status.success() {
        return Err(io::Error::other("Unavailable or unverified run handle"));
    }
    serde_json::from_slice(&result.stdout).map_err(io::Error::other)
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
#[test]
fn restart_safe() {
    use serde_json::json;
    let root = tempfile::tempdir().unwrap();
    let start = json!({"action":"start","directory":root.path().join("handles"),"tool":"codex","executable":"/bin/sleep","workingDirectory":root.path(),"args":["10"]});
    let handle = durable_run(&start).unwrap();
    let mut action = json!({"action":"attach","directory":root.path().join("handles"),"requestId":handle["requestId"]});
    assert_eq!(
        durable_run(&action).unwrap()["generation"],
        handle["generation"]
    );
    action["action"] = json!("stop");
    assert!(durable_run(&action).is_err());
    action["attemptId"] = handle["attemptId"].clone();
    durable_run(&action).unwrap();
    action["action"] = json!("attach");
    for _ in 0..10 {
        std::thread::sleep(std::time::Duration::from_millis(30));
        if durable_run(&action).unwrap()["signal"] == "SIGTERM" {
            return;
        }
    }
    panic!("missing SIGTERM evidence");
}
