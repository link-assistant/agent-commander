//! Public API configuration and diagnostics. No ambient global configuration.
use agent_commander::config::ConfigScope;
use serde_json::json;
use std::{fs, path::Path, time::Duration};

fn scope(text: &str) -> ConfigScope {
    ConfigScope {
        no_config: true,
        inline: vec![text.to_string()],
        ..Default::default()
    }
}

#[test]
fn policies_are_local_to_one_document_and_references_keep_their_identity() {
    let mut config=scope("profile review uses 'p q'\n'p q':\n  read-only true\n  timeout-ms 1h\nprofile audit uses 'p q'");
    config.profile = Some("review".into());
    config
        .inline
        .push("'p q':\n  timeout-ms 1m\nprofile audit uses 'p q'\ndefaults model 'p q'".into());
    let review = config
        .resolve("claude", Path::new("."), &json!({}))
        .unwrap()
        .inspect();
    assert_eq!(review["values"]["read-only"], true);
    assert_eq!(review["values"]["timeout-ms"], 3_600_000);
    assert_eq!(
        review["sources"]["timeout-ms"],
        json!({"source":"inline:1","line":4})
    );
    assert_eq!(review["values"]["model"], "p q");
    config.profile = Some("audit".into());
    let (o, run) = config
        .resolve("claude", Path::new("."), &json!({"read-only":false}))
        .unwrap()
        .options()
        .unwrap();
    assert!(!o.read_only);
    assert_eq!(run.timeout, Some(Duration::from_secs(60)));
    config.inline.push("defaults uses 'p q'".into());
    let error = config
        .resolve("claude", Path::new("."), &json!({}))
        .unwrap_err();
    assert!(error.contains("inline:3:1: uses"), "{error}");
}

#[test]
fn malformed_or_ambiguous_documents_fail_without_leaking_their_values() {
    for (text, reason) in [
        ("defaults: (timeout-ms 60000)", "anonymous"),
        (
            "defaults timeout-ms 1\n# ok\ndefaults json secret-key",
            "inline:1:3: json",
        ),
        ("defaults uses bogus", "defined policy"),
        ("unused: (json true)", "unused named definition"),
        ("p: (json false)\n'p': (json true)", "duplicate"),
        ("p: (uses b)\nb: (uses p)\ndefaults uses p", "cycle"),
        ("schema 2", "schema 1"),
        (
            "defaults json true\ntool pi native env TOKEN (secret-key",
            "Syntax error",
        ),
        ("defaults timeout-ms 4294967296h", "duration"),
        ("defaults timeout-ms 0", "duration"),
        ("defaults native arg flag", "require a tool"),
        (
            "defaults gateway-base-url 'https://secret-key@host'",
            "credentials",
        ),
        (
            "tool pi native env bad-name secret-key",
            "environment variable",
        ),
        ("defaults maximum secret-key", "unknown setting"),
    ] {
        let error = scope(text)
            .resolve("pi", Path::new("."), &json!({}))
            .unwrap_err();
        assert!(
            error.contains(reason) && !error.contains("secret-key"),
            "{text:?}: {error}"
        );
    }
}

#[test]
fn list_replacement_and_reset_keep_zero_and_false_distinct() {
    let mut config=scope("tool claude add-dir 'a b' c\ndefaults add-dir d\ndefaults model sonnet\ndefaults json true\ndefaults timeout-ms 2s");
    config
        .inline
        .push("defaults reset model\ndefaults close-timeout-ms 0\ndefaults json false".into());
    let (o, run) = config
        .resolve("claude", Path::new("."), &json!({}))
        .unwrap()
        .options()
        .unwrap();
    assert!(!o.json);
    assert_eq!(o.model, None);
    assert_eq!(o.launch.additional_directories, ["a b", "c"]);
    assert_eq!(run.close_timeout, Some(Duration::ZERO));
    let (o, run) = config
        .resolve(
            "claude",
            Path::new("."),
            &json!({"timeout-ms":null,"add-dir":["only"]}),
        )
        .unwrap()
        .options()
        .unwrap();
    assert_eq!(o.launch.additional_directories, ["only"]);
    assert!(run.timeout.is_none());
    let (o, _) = scope("tool agent temperature 0.5")
        .resolve("agent", Path::new("."), &json!({"temperature":0}))
        .unwrap()
        .options()
        .unwrap();
    assert_eq!(o.launch.temperature, Some(0.0));
}

#[test]
fn inspection_and_debug_redact_private_settings() {
    let settings=scope("tool codex native env API_KEY confidential\ntool codex native arg --api-key confidential\ntool codex native custom.value confidential\ndefaults prompt confidential")
        .resolve("codex",Path::new("."),&json!({})).unwrap();
    assert!(!format!("{settings:?}").contains("confidential"));
    assert_eq!(
        settings.inspect()["values"]["native.env.API_KEY"],
        "[REDACTED]"
    );
    let (o, _) = settings.options().unwrap();
    assert!(o.redact_command);
    assert_eq!(o.extra_env, [("API_KEY".into(), "confidential".into())]);
    assert_eq!(
        o.extra_args,
        [
            "--api-key",
            "confidential",
            "-c",
            "custom.value=\"confidential\""
        ]
    );
}

#[test]
fn configured_dry_run_redacts_explicit_native_arguments() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_start-agent"))
        .args([
            "--no-config",
            "--tool",
            "claude",
            "--working-directory",
            ".",
            "--dry-run",
            "--config-lino",
            "defaults json true",
            "--tool-arg=--api-token=confidential",
            "--prompt",
            "sample",
        ])
        .output()
        .unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(!stdout.contains("confidential"));
    assert!(stdout.contains("[REDACTED]"));
    assert!(!String::from_utf8_lossy(&output.stderr).contains("confidential"));

    let (options, _) = scope("defaults json true")
        .resolve(
            "codex",
            Path::new("."),
            &json!({"native.arg": ["--key", "confidential"]}),
        )
        .unwrap()
        .options()
        .unwrap();
    assert!(options.redact_command);
    assert_eq!(options.extra_args, ["--key", "confidential"]);
}

#[test]
fn reject_unenforceable_protection_and_connection_options_before_launch() {
    for (tool, text, key) in [
        ("pi", "defaults read-only true", "read-only"),
        (
            "codex",
            "defaults read-only true\ntool codex native sandbox_mode danger-full-access",
            "native.sandbox_mode",
        ),
        (
            "claude",
            "defaults approve-each true\ntool claude native arg --dangerously-skip-permissions",
            "native.arg",
        ),
        (
            "codex",
            "tool codex sandbox workspace-write\ndefaults read-only true",
            "read-only",
        ),
        ("codex", "tool codex connector rpc", "connector"),
        ("codex", "tool codex transport http", "transport"),
        ("pi", "tool pi protocol json-rpc", "protocol"),
        ("pi", "tool pi reasoning-effort high", "reasoning-effort"),
        (
            "opencode",
            "defaults read-only true\ntool opencode endpoint 'https://server'",
            "endpoint",
        ),
    ] {
        let error = scope(text)
            .resolve(tool, Path::new("."), &json!({}))
            .unwrap_err();
        assert!(
            error.starts_with("inline:1:") && error.contains(key),
            "{error}"
        );
    }
    let (o, _) = scope("tool opencode endpoint 'https://server'")
        .resolve("opencode", Path::new("."), &json!({}))
        .unwrap()
        .options()
        .unwrap();
    assert_eq!(o.extra_args, ["--attach", "https://server"]);
}

#[cfg(unix)]
#[tokio::test]
async fn concurrent_live_sessions_keep_stdin_and_private_files_separate() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let executable = dir.path().join("claude");
    fs::write(
        &executable,
        r#"#!/bin/sh
set -eu
while [ "$1" != "--system-prompt-file" ]; do shift; done
printf '%s' "$2" > "$LABEL.path"
cat "$2" > "$LABEL.system"
cat > "$LABEL.stdin"
printf '%s\n' '{"type":"result","subtype":"success","result":"ok"}'
"#,
    )
    .unwrap();
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
    let personal = dir.path().join("user.lino");
    let content = "defaults live-input true\ndefaults attached false\ndefaults json true";
    fs::write(&personal, content).unwrap();
    let config = ConfigScope {
        no_config: true,
        files: vec![personal.clone()],
        ..Default::default()
    };
    let launch = |label: &str| {
        let mut call = config.clone();
        call.inline.push(format!(
            "tool claude native env LABEL {label}\ndefaults system-prompt system-{label}"
        ));
        call.agent(
            "claude",
            dir.path(),
            &json!({"tool-executable":executable,"prompt":label}),
        )
        .unwrap()
    };
    let (mut a, start_a) = launch("a");
    let (mut b, start_b) = launch("b");
    tokio::try_join!(a.start(start_a), b.start(start_b)).unwrap();
    tokio::try_join!(a.send_message("second-a"), b.send_message("second-b")).unwrap();
    let (first, second) =
        tokio::try_join!(a.stop(Default::default()), b.stop(Default::default())).unwrap();
    assert_eq!((first.exit_code, second.exit_code), (Some(0), Some(0)));
    let read = |name: &str| fs::read_to_string(dir.path().join(name)).unwrap();
    assert_ne!(read("a.path"), read("b.path"));
    for label in ["a", "b"] {
        assert_eq!(read(&format!("{label}.system")), format!("system-{label}"));
        assert!(!Path::new(&read(&format!("{label}.path"))).exists());
        let frames = read(&format!("{label}.stdin"))
            .lines()
            .map(|s| {
                serde_json::from_str::<serde_json::Value>(s).unwrap()["message"]["content"].clone()
            })
            .collect::<Vec<_>>();
        assert_eq!(frames, [json!(label), json!(format!("second-{label}"))]);
    }
    assert_eq!(read("user.lino"), content);
    let (o, _) = config
        .resolve("claude", dir.path(), &json!({}))
        .unwrap()
        .options()
        .unwrap();
    assert!(o.extra_env.is_empty() && o.system_prompt.is_none());
}

#[test]
fn future_tool_supplies_its_builder_and_capabilities() {
    let mut config = scope("tool future native arg --units 3\ntool future reasoning-effort high");
    let cwd = Path::new(".");
    assert!(config
        .resolve("future", cwd, &json!({}))
        .unwrap_err()
        .contains("Unknown tool"));
    config.tool_overrides.build_command = Some(std::sync::Arc::new(|o| o.extra_args.join(" ")));
    config.tool_overrides.launch_capabilities = Some(agent_commander::launch_capabilities("codex"));
    let (options, _) = config
        .resolve("future", cwd, &json!({}))
        .unwrap()
        .options()
        .unwrap();
    assert_eq!(options.launch.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(options.extra_args, ["--units", "3"]);
    assert!(options.tool_overrides.build_command.is_some());
}

#[test]
fn standalone_check_and_inspection_do_not_launch_or_consume_stdin() {
    use agent_commander::config::{configure_start, StartAction};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.lino");
    fs::write(&path, "defaults json true\ndefaults timeout-ms 120s").unwrap();
    assert!(matches!(
        configure_start(&["--check-config".into(), path.to_string_lossy().into_owned()]),
        Ok(StartAction::Print(_))
    ));
    let args = [
        "--tool",
        "codex",
        "--no-config",
        "--config",
        path.to_str().unwrap(),
        "--show-config",
        "--json=false",
        "--timeout-ms=30000",
    ]
    .map(String::from);
    let Ok(StartAction::Print(result)) = configure_start(&args) else {
        panic!("expected configuration");
    };
    assert_eq!(result["values"]["json"], false);
    assert_eq!(result["values"]["timeout-ms"], 30000);
    assert_eq!(result["sources"]["json"], json!({"source":"cli","line":0}));
    assert!(configure_start(&["--check-config".into(), "-".into()]).is_err());
}

#[test]
fn gateway_model_can_come_from_the_existing_child_configuration() {
    for (tool, name) in [
        ("agent", "LINK_ASSISTANT_AGENT_CONFIG_CONTENT"),
        ("opencode", "OPENCODE_CONFIG_CONTENT"),
    ] {
        let base = "defaults gateway-token-env TEST_TOKEN\ndefaults gateway-base-url 'https://example.invalid/v1'";
        let native = json!({"model":"local-model", "private":"secret text"});
        let config = scope(&format!("{base}\ntool {tool} native env {name} '{native}'"));
        let report = config
            .resolve(tool, Path::new("."), &json!({}))
            .unwrap()
            .inspect();
        assert!(!report.to_string().contains("secret text"));
        let empty = scope(&format!("{base}\ntool {tool} native env {name} '{{}}'"));
        assert!(empty
            .resolve(tool, Path::new("."), &json!({}))
            .unwrap_err()
            .contains("model"));
    }
}

#[test]
fn legacy_attached_docker_inputs_accept_the_read_only_fixture_mount() {
    use agent_commander::config::{configure_start, StartAction};
    let args = [
        "--no-config",
        "--tool",
        "claude",
        "--working-directory",
        ".",
        "--read-only",
        "--input-file=input.txt",
        "--isolation",
        "docker",
        "--container-name",
        "test",
        "--docker-image",
        "bash:5.2",
        "--attached",
        "--tool-executable",
        "/usr/local/bin/fake-claude",
        "--docker-arg=--volume",
        "--docker-arg=/tmp/fake:/usr/local/bin/fake-claude:ro",
    ]
    .map(String::from);
    let Ok(StartAction::Run { options, start, .. }) = configure_start(&args) else {
        panic!("unconfigured Docker invocation was rejected");
    };
    assert!(options.read_only && start.attached);
    assert_eq!(options.docker.args.len(), 2);
}

#[test]
fn planning_cannot_downgrade_an_independent_read_only_policy() {
    for tool in ["agy", "antigravity", "agent"] {
        let explicit = json!({"plan-only":true});
        assert!(scope("defaults json true")
            .resolve(tool, Path::new("."), &explicit)
            .is_ok());
        let error = scope("defaults read-only true")
            .resolve(tool, Path::new("."), &explicit)
            .unwrap_err();
        assert!(error.contains("inline:1:1: read-only"), "{error}");
    }
}

#[test]
fn start_checks_options_before_required_settings() {
    let run = |args: &[&str]| {
        std::process::Command::new(env!("CARGO_BIN_EXE_start-agent"))
            .args(args)
            .output()
            .unwrap()
    };
    for flag in ["-v", "--version"] {
        let output = run(&[flag]);
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8_lossy(&output.stdout).trim(),
            env!("CARGO_PKG_VERSION")
        );
    }
    for flag in ["-z", "--bogus-flag-xyz", "--bogus=secret"] {
        let output = run(&[flag]);
        assert!(!output.status.success());
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(error.contains("unknown option"), "{error}");
        assert!(!error.contains("secret"));
    }
    let output = run(&["--tool-arg", "--version", "--docker-arg", "-z"]);
    assert!(String::from_utf8_lossy(&output.stderr).contains("--tool is required"));
}
