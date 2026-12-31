#![cfg(unix)]
use agent_commander::{config::ConfigScope, AgentResult};
use serde_json::{json, Value};
use std::{fs, os::unix::fs::PermissionsExt, path::Path};
use tempfile::TempDir;

const PROMPT: &str = "line one\n\"quoted\" $HOME ü\u{2028}end\n";

async fn launch(tool: &str, scenario: &str) -> (AgentResult, TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    let executable = cwd.join(tool);
    fs::write(&executable, include_str!("fixtures/stdio-peer.py")).unwrap();
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(cwd.join("scenario"), scenario).unwrap();
    fs::write(cwd.join("prompt"), PROMPT).unwrap();
    let scope = ConfigScope {
        no_config: true,
        files: ["global.lino", "trial.lino"]
            .into_iter()
            .map(|file| {
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../examples/config")
                    .join(file)
            })
            .collect(),
        ..Default::default()
    };
    let mut options = json!({
        "model":"vendor/model","system-prompt":"guidance",
        "tool-executable":executable,"attached":false,

    });
    if scenario == "stall" {
        options["timeout-ms"] = json!(250);
    }
    if tool == "codex" {
        options["prompt-file"] = json!("prompt");
        options["read-only"] = json!(true);
        options["json-schema"] = json!(r#"{"type":"object"}"#);
    } else {
        options["prompt"] = json!(PROMPT);
    }
    let (mut controller, start) = scope.agent(tool, cwd, &options).unwrap();
    controller.start(start).await.unwrap();
    let result = if scenario == "cancel" {
        controller.cancel().await.unwrap()
    } else {
        controller.stop(Default::default()).await.unwrap()
    };
    (result, dir)
}

fn frames(dir: &TempDir, file: &str) -> Vec<Value> {
    fs::read_to_string(dir.path().join(file))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[tokio::test]
async fn codex_checks_policy_before_sending_the_turn() {
    let (result, dir) = launch("codex", "success").await;
    assert!(result.metadata.success, "{}", result.plain_output);
    assert_eq!(result.session_id.as_deref(), Some("thread"));
    assert_eq!(result.metadata.structured_output, Some(json!({"ok":true})));
    assert_eq!(
        frames(&dir, "argv")[0],
        json!([
            "app-server",
            "--listen",
            "stdio://",
            "-c",
            "agents.max_concurrent_threads_per_session=256"
        ])
    );
    let requests = frames(&dir, "requests");
    let thread = &requests[2]["params"];
    assert_eq!(thread["sandbox"], "read-only");
    assert_eq!(thread["approvalPolicy"], "never");
    assert_eq!(thread["model"], "vendor/model");
    assert_eq!(thread["developerInstructions"], "guidance");
    assert_eq!(
        requests[3]["params"],
        json!({"threadId":"thread","input":[{"type":"text","text":PROMPT}],"effort":"high","outputSchema":{"type":"object"}})
    );
    assert_eq!(
        fs::read_to_string(dir.path().join("prompt")).unwrap(),
        PROMPT
    );
    let (result, dir) = launch("codex", "unsafe").await;
    assert!(!result.metadata.success);
    assert_eq!(frames(&dir, "requests").len(), 3);
}

#[tokio::test]
async fn pi_streams_retries_until_settled() {
    let (result, dir) = launch("pi", "success").await;
    assert!(result.metadata.success, "{}", result.plain_output);
    assert_eq!(
        frames(&dir, "argv")[0],
        json!([
            "--mode",
            "rpc",
            "--no-session",
            "--model",
            "vendor/model",
            "--system-prompt",
            "guidance"
        ])
    );
    assert_eq!(frames(&dir, "requests")[0]["message"], PROMPT);
    let events = result.parsed_output.unwrap();
    assert_eq!(events.last().unwrap()["type"], "agent_settled");
    assert!(events.iter().any(|e| e["text"] == "first\u{2028}second"));
}

#[tokio::test]
async fn rejects_premature_eof_abort_and_timeout() {
    for scenario in ["eof", "malformed", "reject", "aborted", "cancel", "stall"] {
        let (result, _dir) = launch("pi", scenario).await;
        assert!(!result.metadata.success, "{scenario}");
        if scenario == "stall" {
            assert_eq!(result.metadata.error_type.as_deref(), Some("timeout"));
        }
    }
}

#[test]
fn foreground_result_contains_final_text_and_tool_calls() {
    for (tool, connector, answer) in [
        ("codex", "app-server", r#"{"ok":true}"#),
        ("pi", "rpc", "answer"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join(tool);
        fs::write(&executable, include_str!("fixtures/stdio-peer.py")).unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(dir.path().join("scenario"), "success").unwrap();
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_start-agent"))
            .current_dir(dir.path())
            .args([
                "--no-config",
                "--tool",
                tool,
                "--working-directory",
                ".",
                "--config-lino",
                &format!("tool {tool} connector {connector}"),
                "--prompt",
                "go",
                "--result-json",
                "--timeout-ms",
                "10000",
                "--tool-executable",
            ])
            .arg(executable)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{} {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let value: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(value["choices"][0]["message"]["content"], answer);
        assert_eq!(
            value["choices"][0]["message"]["reasoning_content"],
            if tool == "pi" {
                "Check."
            } else {
                "Check.\nReady.\nSummary.\nDetail."
            }
        );
        assert_eq!(value["tool_results"][0]["output"], "ok");
    }
}
