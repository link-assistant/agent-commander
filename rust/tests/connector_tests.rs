//! Same split UTF-8, interleaved RPC and persistent HTTP peers as Node and Bun.
use agent_commander::connectors::ConnectorRegistry;
use serde_json::json;
use std::{path::Path, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
};

fn fixture(name: &str) -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../experiments/connectors")
        .join(name)
}

#[cfg(unix)]
#[tokio::test]
async fn same_session_controls_and_cli() {
    let registry = ConnectorRegistry::default();
    let executable = fixture("rpc-peer.mjs");
    let settings =
        json!({"tool":"codex","connector":"app-server","executable":executable,"timeoutMs":5000});
    assert_eq!(
        registry.probe(settings.clone()).await.unwrap()["version"],
        "0.180.0"
    );
    let mut connection = registry.connect(settings).await.unwrap();
    assert_eq!(connection.session_id.as_deref(), Some("mock-thread"));
    for text in ["héllo", "ask", "hold"] {
        let receipt = connection.send_message(text, "prompt").await.unwrap();
        assert_eq!(receipt["status"], "accepted");
        if text == "hold" {
            assert_eq!(
                connection.send_message("change", "steer").await.unwrap()["status"],
                "accepted"
            );
            assert_eq!(
                connection.send_message("later", "queue").await.unwrap()["status"],
                "queued"
            );
            connection.interrupt().await.unwrap();
        }
        loop {
            let event = connection.next_event().await.unwrap();
            if event["type"] == "request" {
                connection
                    .reply(event["requestId"].clone(), json!("reject"))
                    .await
                    .unwrap();
            }
            if event["type"] == "complete" {
                assert_eq!(
                    event["status"],
                    if text == "hold" {
                        "interrupted"
                    } else {
                        "completed"
                    }
                );
                break;
            }
        }
    }
    connection.close().await.unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_start-agent"))
        .args([
            "--tool",
            "codex",
            "--connector",
            "app-server",
            "--tool-executable",
        ])
        .arg(executable)
        .args(["--prompt", "hello"])
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(text.starts_with("(o:"));
    assert!(text
        .lines()
        .map(|line| agent_commander::notation::parse(line).unwrap())
        .any(|frame| frame["event"]["type"] == "complete"));
}

#[tokio::test]
async fn detach_keeps_server_alive() {
    let mut server = Command::new("node")
        .arg(fixture("server.mjs"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let endpoint = BufReader::new(server.stdout.take().unwrap())
        .lines()
        .next_line()
        .await
        .unwrap()
        .unwrap();
    let registry = ConnectorRegistry::default();
    let options = json!({"tool":"agent","connector":"http","endpoint":endpoint,"token":"integration-test","timeoutMs":5000});
    let mut first = registry.connect(options.clone()).await.unwrap();
    first.send_message("first", "prompt").await.unwrap();
    while first.next_event().await.unwrap()["type"] != "complete" {}
    first.detach().await.unwrap();
    let mut resume = options.clone();
    resume["json"] = true.into();
    resume["resume"] = "shared".into();
    let mut second = registry.connect(resume).await.unwrap();
    second.send_message("second", "prompt").await.unwrap();
    assert_eq!(second.stop().await.unwrap()["turnId"], "2");
    assert_eq!(registry.probe(options).await.unwrap()["available"], true);
    drop(server.stdin.take());
    assert!(server.wait().await.unwrap().success());
}
