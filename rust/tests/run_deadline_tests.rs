#![cfg(unix)]

use agent_commander::{agent, launch_capabilities, Agent, AgentOptions, AgentStartOptions};
use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

fn fake_tool(body: &str) -> (tempfile::TempDir, Agent) {
    fake_tool_with_options(
        body,
        AgentOptions {
            prompt: Some("hi".into()),
            ..Default::default()
        },
    )
}

fn fake_tool_with_options(body: &str, options: AgentOptions) -> (tempfile::TempDir, Agent) {
    let dir = tempfile::tempdir().unwrap();
    let executable = dir.path().join("claude");
    std::fs::write(&executable, format!("#!/bin/bash\n{body}\n")).unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
    let controller = agent(AgentOptions {
        tool: "claude".into(),
        working_directory: dir.path().to_str().unwrap().into(),
        executable: Some(executable.to_str().unwrap().into()),
        json: true,
        ..options
    })
    .unwrap();
    (dir, controller)
}

fn deadline() -> AgentStartOptions {
    AgentStartOptions {
        timeout: Some(Duration::from_millis(350)),
        close_timeout: Some(Duration::from_millis(100)),
        ..Default::default()
    }
}

#[tokio::test]
async fn deadline_starts_without_stop_and_preserves_partial_usage() {
    let (dir, mut controller) = fake_tool(
        r#"
trap 'printf term > received; exit 0' TERM
printf '%s\n' '{"type":"assistant","message":{"usage":{"input_tokens":17,"output_tokens":3}}}'
sleep 8 & wait
"#,
    );
    controller.start(deadline()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(
        std::fs::read_to_string(dir.path().join("received")).unwrap(),
        "term"
    );
    let result = controller.stop(Default::default()).await.unwrap();
    assert!(launch_capabilities("claude").timeout);
    assert_eq!(result.exit_code, None);
    assert_eq!(result.error_type.as_deref(), Some("timeout"));
    assert_eq!(result.metadata.exit_code, None);
    assert_eq!(result.metadata.error_type.as_deref(), Some("timeout"));
    assert!(!result.metadata.success);
    assert_eq!(result.usage.as_ref().unwrap()["inputTokens"], 17);
    assert_eq!(result.usage.as_ref().unwrap()["outputTokens"], 3);
    assert_eq!(result.parsed_output.unwrap()[0]["type"], "assistant");
}

#[tokio::test]
async fn deadline_kills_a_descendant_that_ignores_term() {
    let (_dir, mut controller) = fake_tool(
        r#"
(trap '' TERM; sleep 8; printf late) &
printf ready
exit 0
"#,
    );
    controller.start(deadline()).await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), controller.stop(Default::default()))
        .await
        .expect("SIGKILL should close the process group before the tool exits")
        .unwrap();
    assert_eq!(result.error_type.as_deref(), Some("timeout"));
    assert_eq!(result.plain_output, "ready");
}

#[tokio::test]
async fn deadline_covers_the_first_live_input_write() {
    let (_dir, mut controller) = fake_tool_with_options(
        "printf started; sleep 8",
        AgentOptions {
            prompt: Some("a".repeat(1024 * 1024)),
            live_input: true,
            ..Default::default()
        },
    );
    tokio::time::timeout(Duration::from_secs(5), controller.start(deadline()))
        .await
        .expect("the deadline should release the blocked first write")
        .unwrap();
    let result = controller.stop(Default::default()).await.unwrap();
    assert_eq!(result.error_type.as_deref(), Some("timeout"));
    assert_eq!(result.plain_output, "started");
}

#[tokio::test]
async fn normal_exit_before_deadline_is_preserved_when_stop_is_called_later() {
    let (_dir, mut controller) = fake_tool("printf finished; exit 7");
    controller.start(deadline()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(450)).await;
    let result = controller.stop(Default::default()).await.unwrap();
    assert_eq!(result.exit_code, Some(7));
}

#[test]
fn cli_reports_exit_124_and_preserves_partial_output() {
    let (dir, _controller) = fake_tool("printf started; sleep 8");
    let result = std::process::Command::new(env!("CARGO_BIN_EXE_start-agent"))
        .args([
            "--tool",
            "claude",
            "--tool-executable",
            dir.path().join("claude").to_str().unwrap(),
            "--working-directory",
            dir.path().to_str().unwrap(),
            "--prompt",
            "hi",
            "--timeout-ms",
            "350",
            "--close-timeout-ms",
            "100",
        ])
        .output()
        .unwrap();
    assert_eq!(result.status.code(), Some(124), "{result:?}");
    assert!(String::from_utf8_lossy(&result.stdout).contains("started"));
    assert!(String::from_utf8_lossy(&result.stderr).contains("exceeded its run deadline"));
}
