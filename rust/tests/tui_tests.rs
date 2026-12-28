#![cfg(unix)]

use agent_commander::tui::{
    build_agent_tui_launch, capture_agent_tui, normalize_tui_transcript, AgentTuiEvent,
    AgentTuiOptions,
};
use command_stream::terminal::{TerminalInteraction, TerminalKey, TerminalResize};
use std::time::Duration;
use tempfile::tempdir;

const TOOLS: [&str; 6] = ["claude", "codex", "opencode", "agent", "gemini", "qwen"];

#[test]
fn selects_interactive_launches_for_every_supported_tool() {
    for tool in TOOLS {
        let launch = build_agent_tui_launch(&AgentTuiOptions {
            tool: tool.into(),
            working_directory: "/workspace".into(),
            executable: Some(format!("{tool}-test")),
            model: Some("test-model".into()),
            ..AgentTuiOptions::default()
        })
        .expect("interactive launch");

        assert_eq!(launch.file, format!("{tool}-test"));
        assert_eq!(
            launch.cwd.expect("working directory").to_string_lossy(),
            "/workspace"
        );
        for headless in ["exec", "run", "--json", "stream-json"] {
            assert!(
                !launch.args.iter().any(|argument| argument == headless),
                "{tool}"
            );
        }
    }
}

#[test]
fn maps_interactive_safety_and_resume_options() {
    let launch = |tool: &str, read_only: bool, approve_each: bool| {
        build_agent_tui_launch(&AgentTuiOptions {
            tool: tool.into(),
            working_directory: "/workspace".into(),
            executable: Some(format!("{tool}-test")),
            resume: Some("session-1".into()),
            read_only,
            approve_each,
            ..AgentTuiOptions::default()
        })
        .expect("interactive launch")
        .args
    };

    assert_eq!(
        launch("claude", true, false),
        [
            "--permission-mode",
            "plan",
            "--resume",
            "session-1",
            "--ax-screen-reader"
        ]
    );
    assert_eq!(
        launch("codex", true, false),
        [
            "--sandbox",
            "read-only",
            "--ask-for-approval",
            "never",
            "--no-alt-screen",
            "resume",
            "session-1",
        ]
    );
    assert_eq!(
        launch("opencode", false, true),
        ["--mini", "--no-replay", "--session", "session-1"]
    );
    assert_eq!(
        launch("agent", false, true),
        ["--permission-mode", "ask", "--resume", "session-1"]
    );
    assert_eq!(
        launch("gemini", false, true),
        ["--approval-mode", "default", "--resume", "session-1"]
    );
    assert_eq!(
        launch("qwen", true, false),
        ["--read-only", "--resume", "session-1"]
    );
}

#[test]
fn drives_and_normalizes_every_agent_client() {
    let script = r#"
printf '\033[2J\033[Hready:%s:%s\n' "$0" "$(stty size)"
IFS= read -r answer
printf '\033[2J\033[Huser:%s\ntool_call:read README.md\nwaiting-resize:%s\n' "$answer" "$(stty size)"
while [ "$(stty size)" != "10 40" ]; do sleep 0.01; done
printf '\033[2J\033[Huser:%s\ntool_call:read README.md\nassistant:%s completed\nresized:%s\n' "$answer" "$0" "$(stty size)"
"#;

    for tool in TOOLS {
        let artifacts = tempdir().expect("artifact directory");
        let capture = capture_agent_tui(AgentTuiOptions {
            tool: tool.into(),
            working_directory: std::env::current_dir().expect("current directory"),
            executable: Some("/bin/sh".into()),
            prefix_args: vec!["-c".into(), script.into(), tool.into()],
            prompt: Some("hello".into()),
            cols: 24,
            rows: 6,
            settle_duration: Duration::from_millis(10),
            timeout: Duration::from_secs(3),
            interactions: vec![TerminalInteraction {
                after: Some("waiting-resize".into()),
                resize: Some(TerminalResize { cols: 40, rows: 10 }),
                ..TerminalInteraction::default()
            }],
            artifact_directory: Some(artifacts.path().into()),
            frame_format: if tool == "codex" {
                agent_commander::tui::FrameFormat::Json
            } else {
                agent_commander::tui::FrameFormat::default()
            },
            ..AgentTuiOptions::default()
        })
        .expect("interactive capture");

        assert_eq!(capture.terminal.exit_code, 0, "{tool}");
        assert_eq!(
            capture.events,
            vec![
                AgentTuiEvent::Message {
                    role: "user".into(),
                    content: "hello".into(),
                },
                AgentTuiEvent::ToolCall {
                    name: "read".into(),
                    input: "README.md".into(),
                },
                AgentTuiEvent::Message {
                    role: "assistant".into(),
                    content: format!("{tool} completed"),
                },
            ],
            "{tool}"
        );
        assert!(
            capture.terminal.transcript.contains("resized:10 40"),
            "{tool}"
        );
        assert!(artifacts.path().join("recording.svg").is_file(), "{tool}");
        let frames = if tool == "codex" {
            "frames.json"
        } else {
            "frames.lino"
        };
        let text = std::fs::read_to_string(artifacts.path().join(frames)).unwrap();
        assert_eq!(text.starts_with('['), tool == "codex");
        assert_eq!(
            agent_commander::notation::parse(&text)
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            capture.terminal.frames.len()
        );
    }
}

#[test]
fn keeps_repeated_semantic_events_in_order() {
    assert_eq!(
        normalize_tui_transcript("user:same\nassistant:first\nuser:same\ntool_call:read README.md"),
        vec![
            AgentTuiEvent::Message {
                role: "user".into(),
                content: "same".into(),
            },
            AgentTuiEvent::Message {
                role: "assistant".into(),
                content: "first".into(),
            },
            AgentTuiEvent::Message {
                role: "user".into(),
                content: "same".into(),
            },
            AgentTuiEvent::ToolCall {
                name: "read".into(),
                input: "README.md".into(),
            },
        ]
    );
}

#[test]
fn prompt_uses_enter_control_key() {
    let options = AgentTuiOptions {
        prompt_key: TerminalKey::Enter,
        ..AgentTuiOptions::default()
    };
    assert_eq!(options.prompt_key, TerminalKey::Enter);
}

#[test]
fn unset_env_runs_the_launch_through_env() {
    let launch = build_agent_tui_launch(&AgentTuiOptions {
        tool: "claude".into(),
        working_directory: "/workspace".into(),
        executable: Some("claude-test".into()),
        extra_env: [("GH_TOKEN".to_string(), "x".to_string())].into(),
        unset_env: vec!["GH_TOKEN".into()],
        ..AgentTuiOptions::default()
    })
    .expect("interactive launch");

    assert_eq!(launch.file, "env");
    assert_eq!(launch.args[..3], ["-u", "GH_TOKEN", "claude-test"]);
    assert!(!launch.env.contains_key("GH_TOKEN"));

    let invalid = build_agent_tui_launch(&AgentTuiOptions {
        tool: "claude".into(),
        working_directory: "/workspace".into(),
        unset_env: vec!["A=B".into()],
        ..AgentTuiOptions::default()
    });
    assert!(invalid.is_err());
}

#[test]
fn passes_frame_and_recording_modes_to_command_stream() {
    let script = r"
for screen in one two three; do printf '\033[2J\033[H%s\n' $screen; sleep 0.05; done
";
    let capture_with = |frames_on_write: bool, recording: bool| {
        capture_agent_tui(AgentTuiOptions {
            tool: "claude".into(),
            working_directory: std::env::current_dir().expect("current directory"),
            executable: Some("/bin/sh".into()),
            prefix_args: vec!["-c".into(), script.into(), "claude".into()],
            cols: 20,
            rows: 4,
            settle_duration: Duration::from_millis(10),
            timeout: Duration::from_secs(3),
            frames_on_write,
            recording,
            ..AgentTuiOptions::default()
        })
        .expect("interactive capture")
        .terminal
    };

    let full = capture_with(true, true);
    assert!(full.frames.len() >= 3, "{} frames", full.frames.len());
    assert_ne!(full.asciicast.events.len(), 0);

    // Without recording only the latest frame and no cast events remain.
    let latest = capture_with(true, false);
    assert_eq!(latest.frames.len(), 1);
    assert_eq!(latest.asciicast.events.len(), 0);
    assert!(latest.transcript.contains("three"));
}

#[test]
fn claude_tui_reads_the_system_prompt_from_a_file() {
    let launch =
        agent_commander::tui::build_agent_tui_launch(&agent_commander::tui::AgentTuiOptions {
            tool: "claude".into(),
            working_directory: "/tmp".into(),
            system_prompt: Some("PRIVATE".into()),
            system_prompt_file: Some("/tmp/sp.txt".into()),
            ..Default::default()
        })
        .unwrap();
    assert!(!launch.args.iter().any(|a| a.contains("PRIVATE")));
    let at = launch
        .args
        .iter()
        .position(|a| a == "--append-system-prompt-file")
        .unwrap();
    assert_eq!(launch.args[at + 1], "/tmp/sp.txt");
}
