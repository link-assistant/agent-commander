#![cfg(unix)]
use agent_commander::conversation;
use link_assistant_conversation::decode_lino;

#[tokio::test]
async fn portable_archives_replay_ordered_native_messages() {
    let source = r#"{"type":"session_meta","payload":{"id":"session"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"a < b & c"}]}}"#;
    let lino = conversation(&["export", "codex", "-", "@.lino"], source)
        .await
        .unwrap();
    let graph = decode_lino(&lino).unwrap();
    assert_eq!(graph.nodes[0].id, "session");
    for extension in ["@.json", "@.yaml", "@.xml"] {
        let archive = conversation(&["import", "@.lino", extension], &lino)
            .await
            .unwrap();
        let replay = conversation(&["replay", extension], &archive)
            .await
            .unwrap();
        assert!(replay.contains("a < b & c"));
        let restored = conversation(&["import", extension, "@.lino"], &archive)
            .await
            .unwrap();
        assert_eq!(graph, decode_lino(&restored).unwrap());
    }
}

#[tokio::test]
async fn resume_passes_portable_context_and_records_the_next_turn() {
    use std::{fs, os::unix::fs::PermissionsExt};
    let temp = tempfile::tempdir().unwrap();
    let mock = temp.path().join("mock");
    let output = temp.path().join("run.lino");
    fs::write(
        &mock,
        r#"#!/bin/sh
grep -q previous || exit 1
echo '{"type":"item.completed","item":{"type":"agent_message","text":"next"}}'
echo '{"type":"turn.completed"}'
"#,
    )
    .unwrap();
    fs::set_permissions(&mock, fs::Permissions::from_mode(0o700)).unwrap();
    let input = conversation(
        &["export", "agent", "-", "@.json"],
        r#"{"info":{"role":"user"},"parts":[{"type":"text","text":"previous"}]}"#,
    )
    .await
    .unwrap();
    let name = output.to_str().unwrap();
    conversation(
        &[
            "resume",
            "@.json",
            name,
            "--tool",
            "codex",
            "--executable",
            mock.to_str().unwrap(),
            "--prompt",
            "go",
        ],
        &input,
    )
    .await
    .unwrap();
    let replay = conversation(&["replay", name], "").await.unwrap();
    assert!(replay.contains("previous") && replay.contains("next"));
}

#[test]
fn cli_reads_piped_transcripts_and_portable_archives() {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let pipe = |args: &[&str], input: &[u8]| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_conversation-agent"))
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(input).unwrap();
        let result = child.wait_with_output().unwrap();
        assert!(result.status.success());
        result.stdout
    };
    let archive = pipe(
        &["export", "opencode", "-", "@.lino"],
        br#"{"type":"user","text":"read from stdin"}"#,
    );
    let replay = pipe(&["replay", "@.lino"], &archive);
    assert!(String::from_utf8(replay)
        .unwrap()
        .contains("read from stdin"));
}

#[tokio::test]
async fn standalone_sessions_and_commander_interoperate_in_both_directions() {
    use link_assistant_conversation::{decode_xml, encode_yaml, export_session, import_jsonl};
    use serde_json::{json, Value};

    let source = json!({
        "info":{"id":"session"},
        "messages":[
            {"id":"a","role":"user","text":"question"},
            {"id":"b","role":"assistant","text":"alternate"},
            {"id":"c","parentId":"a","role":"assistant","text":"reply"}
        ]
    });
    let upstream = import_jsonl(&source.to_string(), "opencode").unwrap();
    let yaml = encode_yaml(&upstream).unwrap();
    let restored = conversation(&["import", "@.yaml", "-", "--target", "session"], &yaml)
        .await
        .unwrap();
    assert_eq!(serde_json::from_str::<Value>(&restored).unwrap(), source);
    let xml = conversation(&["export", "opencode", "-", "@.xml"], &source.to_string())
        .await
        .unwrap();
    let restored = export_session(&decode_xml(&xml).unwrap()).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&restored).unwrap(), source);
    let fork = conversation(&["replay", "@.xml", "--until", "record:4"], &xml)
        .await
        .unwrap();
    assert!(fork.contains("question") && fork.contains("reply") && !fork.contains("alternate"));
}
