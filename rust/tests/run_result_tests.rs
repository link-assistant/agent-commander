//! Exercise the same native streams as the JS CLI.
#![cfg(unix)]
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;

#[test]
fn start_agent_reports_activity_and_outcome() {
    let fixtures: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/run-result.json")).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let tool = dir.path().join("tool");
    for fixture in fixtures {
        let events = fixture["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(
            &tool,
            format!("#!/bin/sh\necho diagnostic >&2\ncat <<'END'\n{events}\nEND\n"),
        )
        .unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_start-agent"))
            .args([
                "--tool",
                fixture["tool"].as_str().unwrap(),
                "--working-directory",
            ])
            .arg(dir.path())
            .arg("--tool-executable")
            .arg(&tool)
            .args(["--prompt", "test", "--result-json"])
            .output()
            .unwrap();
        let result: Value =
            serde_json::from_slice(&output.stdout).unwrap_or_else(|_| panic!("{output:?}"));
        let success = fixture["status"] == "settled";
        assert_eq!(output.status.code(), Some(i32::from(!success)), "{result}");
        assert_eq!(result["status"], fixture["status"]);
        assert_eq!(result["success"], success);
        assert_eq!(result["tool"], fixture["tool"]);
        assert_eq!(result["exit_code"], 0);
        if let Some(expected) = fixture.get("outcome") {
            assert_eq!(&result["outcome"], expected);
        }
        let choice = &result["choices"][0];
        assert_eq!(choice["finish_reason"], json!(success.then_some("stop")));
        let message = &choice["message"];
        assert_eq!(message["role"], "assistant");
        assert_eq!(message["content"], fixture["content"]);
        assert_eq!(message.get("reasoning_content"), fixture.get("reasoning"));
        let receipts = result["tool_results"].as_array().unwrap();
        let calls = message["tool_calls"].as_array().unwrap();
        assert_eq!(calls.len(), receipts.len());
        let actual: Vec<_> = calls
            .iter()
            .zip(receipts)
            .map(|(call, receipt)| {
                assert_eq!(call["type"], "function");
                assert_eq!(receipt["tool_call_id"], call["id"]);
                let function = &call["function"];
                let args: Value =
                    serde_json::from_str(function["arguments"].as_str().unwrap()).unwrap();
                json!([
                    call["id"],
                    function["name"],
                    args,
                    receipt["status"],
                    receipt["output"]
                ])
            })
            .collect();
        assert_eq!(json!(actual), fixture["calls"]);
    }
}
