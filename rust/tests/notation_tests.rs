//! Public document formats and their native JSON boundaries.
use agent_commander::{codex_mcp_servers_override, json_schema_arg, notation};
use serde_json::json;

#[test]
fn nested_documents_and_line_records_round_trip() {
    let value = json!({"property": "value", "nested": {"prompt":"one\ntwo", "empty":{}, "list": [true, false, null, 0, 1.25, "1"]}});
    let pretty = notation::stringify(&value).unwrap();
    assert!(pretty.starts_with("(\n"));
    assert_eq!(notation::parse(&pretty).unwrap(), value);
    let line = notation::stringify_line(&value).unwrap();
    assert!(!line.contains('\n'));
    assert_eq!(
        notation::parse_lines(&format!("{line}\n{value}\n")).unwrap(),
        [value.clone(), value]
    );
    assert!(notation::parse("(\n key one\n key two\n)").is_err());
    assert!(notation::parse("(\n unclosed true").is_err());
}

const MCP: &str = "(\n mcpServers (\n  demo (\n   command example\n  )\n )\n)";

#[test]
fn translates_lino_schemas_and_mcp_overrides() {
    let schema = "(\n type object\n required (answer)\n properties (\n  answer (\n   type string\n  )\n )\n)";
    assert_eq!(
        json_schema_arg(schema),
        json_schema_arg(
            r#"{"properties":{"answer":{"type":"string"}},"type":"object","required":["answer"]}"#
        )
    );
    assert_eq!(
        codex_mcp_servers_override(MCP).unwrap(),
        r#"mcp_servers={demo = {command = "example"}}"#
    );
}

#[cfg(unix)]
#[test]
fn result_lino_stages_and_removes_native_server_settings() {
    use std::{fs, os::unix::fs::PermissionsExt, process::Command};
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source.lino");
    fs::write(&source, MCP).unwrap();
    let tool = dir.path().join("claude");
    fs::write(
        &tool,
        r#"#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    --mcp-config) printf '%s' "$2" > staged-path; cat "$2" > config; shift ;;
    --json-schema) printf '%s' "$2" > schema; shift ;;
  esac
  shift
done
echo '{"type":"result","subtype":"success","session_id":"s","result":"ok"}'
"#,
    )
    .unwrap();
    fs::set_permissions(&tool, fs::Permissions::from_mode(0o700)).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_start-agent"))
        .args(["--tool", "claude", "--no-config", "--working-directory"])
        .arg(dir.path())
        .arg("--tool-executable")
        .arg(tool)
        .args([
            "--mcp-config",
            "source.lino",
            "--schema",
            "(\n type object\n)",
            "--prompt",
            "hi",
            "--result",
        ])
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(text.starts_with('('), "{text}");
    let result = notation::parse(&text).unwrap();
    assert_eq!(result["choices"][0]["message"]["content"], "ok");
    let read = |name| fs::read_to_string(dir.path().join(name)).unwrap();
    assert_eq!(read("source.lino"), MCP);
    assert!(!std::path::Path::new(&read("staged-path")).exists());
    assert_eq!(read("schema"), r#"{"type":"object"}"#);
    assert_eq!(
        read("config"),
        r#"{"mcpServers":{"demo":{"command":"example"}}}"#
    );
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn monitor_accepts_lino_sessions_and_reports_in_both_formats() {
    let file = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(file.path(), "()").unwrap();
    for json in [false, true] {
        let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_monitor-agent"));
        command
            .args(["--pid", "99999999", "--sessions"])
            .arg(file.path());
        if json {
            command.arg("--json");
        }
        let output = command.output().unwrap();
        assert!(output.status.success(), "{output:?}");
        let report = String::from_utf8(output.stdout).unwrap();
        assert_eq!(report.trim(), if json { "[]" } else { "()" });
    }
}

#[cfg(unix)]
#[tokio::test]
async fn conversation_receipts_and_replay_have_json_compatibility() {
    use agent_commander::conversation;
    let source = "(\n type user\n text hello\n)";
    let archive = conversation(&["export", "opencode", "-", "@.lino"], source)
        .await
        .unwrap();
    for operation in ["inspect", "replay"] {
        let result = conversation(&[operation, "@.lino"], &archive)
            .await
            .unwrap();
        let json = conversation(&[operation, "@.lino", "--json"], &archive)
            .await
            .unwrap();
        assert!(result.starts_with('('));
        assert_eq!(
            notation::parse(&result).unwrap(),
            serde_json::from_str::<serde_json::Value>(&json).unwrap()
        );
    }
}

#[test]
fn converts_relative_lino_schema_files_without_modifying_them() {
    use agent_commander::{build_agent_command, AgentCommandOptions, LaunchOptions};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("schema.lino");
    let schema = "(\n type object\n)";
    std::fs::write(&path, schema).unwrap();
    for tool in ["claude", "qwen", "codex"] {
        let command = |launch| {
            build_agent_command(&AgentCommandOptions {
                tool: tool.into(),
                working_directory: dir.path().to_string_lossy().into_owned(),
                launch,
                ..Default::default()
            })
        };
        assert_eq!(
            command(LaunchOptions {
                json_schema_file: Some("schema.lino".into()),
                ..Default::default()
            }),
            command(LaunchOptions {
                json_schema: Some(r#"{"type":"object"}"#.into()),
                ..Default::default()
            })
        );
    }
    assert_eq!(std::fs::read_to_string(path).unwrap(), schema);
}

#[cfg(unix)]
#[test]
fn monitor_embeds_passive_diagnostics() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_monitor-agent"))
        .args([
            "--forest",
            "--sockets",
            "--native",
            "--home-evidence",
            "--json",
            "--pid",
            &std::process::id().to_string(),
        ])
        .output()
        .unwrap();
    assert!(output.status.success());
    let graph: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(
        graph["coverage"]["processes"]["enumerated"]
            .as_u64()
            .unwrap()
            > 0
    );
    assert!(graph["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["pid"] == std::process::id() && row.get("tty").is_some()));
    assert!(graph["edges"].is_array());
}

#[cfg(unix)]
#[test]
fn monitor_inventory_preserves_strict_status_and_provider_coverage() {
    let audit = include_str!("../../docs/monitor-audit.md");
    for tool in agent_commander::list_tools() {
        assert!(audit.contains(&format!("| {tool} |")));
    }
    let home = tempfile::tempdir().unwrap();
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_monitor-agent"))
        .args(["--strict", "--json", "--store"])
        .arg(format!("opencode={}", home.path().display()))
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    let graph: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(graph["inventory"][0]["total"].is_null());
    assert!(graph["coverage"]["sockets"]["peerConnections"].is_number());
    assert!(!home.path().join("opencode.db").exists());
}
