//! The JavaScript suite consumes the same documents and expected argv.
use links_notation::{parse_lino_to_links, resolve_references, ResolvedGraph};
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
};

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../examples/config")
        .join(name)
}

fn graph(name: &str) -> ResolvedGraph {
    let source = fs::read_to_string(fixture(&format!("{name}.lino"))).unwrap();
    resolve_references(&parse_lino_to_links(&source).unwrap()).unwrap()
}

#[test]
fn ordered_references_without_accidental_definitions() {
    let expected: Value =
        serde_json::from_str(&fs::read_to_string(fixture("graph.json")).unwrap()).unwrap();
    for (name, count) in [("global", 9), ("trial", 5), ("inline", 1)] {
        let g = graph(name);
        assert_eq!(g.roots.len(), count);
        assert!(!g.nodes.iter().any(|node| node.defined && node.id.is_some()));
        let rows = g
            .roots
            .iter()
            .map(|&root| {
                assert_eq!(g.nodes[root].id, None);
                g.nodes[root]
                    .values
                    .iter()
                    .map(|&edge| g.nodes[edge].id.as_deref().unwrap())
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        assert_eq!(serde_json::json!(rows), expected[name]);
    }
    let policy = graph("shared");
    let handle = policy.by_id["review-policy"];
    assert!(policy.nodes[handle].defined);
    assert_eq!(policy.roots[0], handle);
    assert_eq!(policy.roots.len(), 3);
    for &root in &policy.roots[1..] {
        assert_eq!(policy.nodes[root].values[3], handle);
    }
}

#[cfg(unix)]
#[test]
fn inspect_and_launch_every_adapter() {
    use std::{os::unix::fs::PermissionsExt, process::Command};

    let dir = tempfile::tempdir().unwrap();
    let executable = dir.path().join("probe");
    fs::write(&executable, include_str!("fixtures/config-probe.sh")).unwrap();
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
    let read = |name: &str| fs::read_to_string(dir.path().join(name)).unwrap();
    let tools: Value =
        serde_json::from_str(&fs::read_to_string(fixture("adapters.json")).unwrap()).unwrap();
    for (tool, spec) in tools.as_object().unwrap() {
        let run = |inspect: bool| {
            let mut cli = Command::new(env!("CARGO_BIN_EXE_start-agent"));
            cli.current_dir(dir.path())
                .env_remove("AC_CONFIG_PROBE")
                .args(["--no-config", "--tool", tool, "--working-directory"])
                .arg(dir.path())
                .arg("--config")
                .arg(fixture("global.lino"))
                .arg("--config")
                .arg(fixture("adapters.lino"))
                .args([
                    "--prompt",
                    "literal config-free prompt",
                    "--tool-executable",
                ])
                .arg(&executable);
            if tool == "claude" {
                cli.args(["--profile", "review"]);
            }
            if inspect {
                cli.arg("--show-config");
            }
            let output = cli.output().unwrap();
            assert!(
                output.status.success(),
                "{tool}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            output.stdout
        };
        let config: Value =
            agent_commander::notation::parse(std::str::from_utf8(&run(true)).unwrap()).unwrap();
        assert_eq!(config["values"]["model"], spec["model"]);
        assert_eq!(config["values"]["json"], true);
        let (timeout, line) = if tool == "claude" {
            (300_000, 9)
        } else {
            (900_000, 2)
        };
        assert_eq!(config["values"]["timeout-ms"], timeout);
        assert_eq!(config["sources"]["timeout-ms"]["line"], line);
        run(false);
        let text = read("argv");
        let argv = text.lines().collect::<Vec<_>>();
        let model_flag = if tool == "gemini" { "-m" } else { "--model" };
        assert!(argv
            .windows(2)
            .any(|pair| pair[0] == model_flag && pair[1] == spec["model"]));
        for arg in spec["args"].as_array().unwrap() {
            assert!(argv.contains(&arg.as_str().unwrap()), "{tool}: {argv:?}");
        }
        assert_eq!(argv.contains(&"--no-session"), tool == "pi");
        assert_eq!(
            read("environment"),
            if tool == "pi" { "private-pi" } else { "" }
        );
        assert_eq!(text.contains("max_concurrent_threads"), tool == "codex");
        if tool == "codex" {
            assert_eq!(read("stdin").trim_end(), "literal config-free prompt");
        }
        if tool == "claude" {
            assert!(!argv.contains(&"--dangerously-skip-permissions"));
        }
    }
}

#[test]
fn global_trusted_project_temporary_and_single_invocation_examples() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    for folder in ["agent-commander", ".agent-commander"] {
        fs::create_dir(cwd.join(folder)).unwrap();
    }
    let global = cwd.join("agent-commander/config.lino");
    fs::copy(fixture("global.lino"), &global).unwrap();
    fs::write(
        cwd.join(".agent-commander/config.lino"),
        "tool claude timeout-ms 42s\ndefaults json false",
    )
    .unwrap();
    for name in ["global.lino", "trial.lino", "shared.lino"] {
        fs::copy(fixture(name), cwd.join(name)).unwrap();
    }
    let rows: Vec<Value> =
        serde_json::from_str(&fs::read_to_string(fixture("scenarios.json")).unwrap()).unwrap();
    for row in rows {
        let args = row["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap());
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_start-agent"))
            .current_dir(cwd)
            .env("XDG_CONFIG_HOME", cwd)
            .env(
                "AGENT_COMMANDER_CONFIG",
                if row["overlay"] == true {
                    "trial.lino"
                } else {
                    ""
                },
            )
            .args(["--show-config", "--working-directory", "."])
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{row}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let result: Value =
            agent_commander::notation::parse(std::str::from_utf8(&output.stdout).unwrap()).unwrap();
        for (key, value) in row["values"].as_object().unwrap() {
            assert_eq!(&result["values"][key], value, "{key}: {row}");
            assert!(result["sources"][key]["source"].is_string());
        }
    }
    assert_eq!(
        fs::read(global).unwrap(),
        fs::read(fixture("global.lino")).unwrap()
    );
    assert_eq!(
        fs::read(cwd.join("trial.lino")).unwrap(),
        fs::read(fixture("trial.lino")).unwrap()
    );
}

#[test]
fn nested_settings_share_the_schema_and_provenance() {
    use agent_commander::{config::ConfigScope, notation};
    use serde_json::json;
    let mut scope = ConfigScope {
        no_config: true,
        files: vec![fixture("object.lino")],
        profile: Some("review".into()),
        ..Default::default()
    };
    let inspect = |scope: &ConfigScope, tool| {
        scope
            .resolve(tool, Path::new("."), &json!({}))
            .map(|c| c.inspect())
    };
    let result = inspect(&scope, "claude").unwrap();
    assert_eq!(result["values"]["timeout-ms"], 300_000);
    assert_eq!(result["sources"]["timeout-ms"]["line"], 26);
    assert_eq!(result["values"]["close-timeout-ms"], 0);
    assert_eq!(result["values"]["model"], "sonnet");
    assert_eq!(
        result["values"]["add-dir"],
        json!(["docs and examples", "src"])
    );
    assert_eq!(
        inspect(&scope, "codex").unwrap()["values"]
            ["native.agents.max_concurrent_threads_per_session"],
        256
    );
    let launch = scope
        .resolve(
            "claude",
            Path::new("."),
            &json!({
                "json-schema": {"type": "object"}, "mcp-config": {"mcpServers": {}}
            }),
        )
        .unwrap()
        .options()
        .unwrap()
        .0
        .launch;
    assert_eq!(
        notation::parse(&launch.json_schema.unwrap()).unwrap()["type"],
        "object"
    );
    assert_eq!(
        notation::parse(&launch.mcp_config.unwrap()).unwrap()["mcpServers"],
        json!({})
    );
    let reset = json!({"defaults":{"json":false,"model":null}});
    for input in [notation::stringify_line(&reset).unwrap(), reset.to_string()] {
        scope.inline = vec![input];
        let result = inspect(&scope, "claude").unwrap();
        assert_eq!(result["values"]["json"], false);
        assert!(result["values"]["model"].is_null());
    }
    for (input, error) in [
        (
            "(\n defaults (\n  timeout-ms bad\n )\n)",
            "inline:1:3: timeout-ms",
        ),
        ("(\n json false\n json true\n)", "duplicate"),
    ] {
        scope.inline = vec![input.into()];
        assert!(inspect(&scope, "claude").unwrap_err().contains(error));
    }
}

#[test]
fn argument_objects_keep_values_out_of_the_option_stream() {
    use agent_commander::notation;
    let args=notation::stringify(&serde_json::json!({"tool":"claude","noConfig":true,"showConfig":true,"prompt":"--connector","configLino":{"defaults":{"timeoutMs":"2m"}}})).unwrap();
    let run = |flags: &[&str]| {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_start-agent"))
            .args(["--args-lino", &args])
            .args(flags)
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        String::from_utf8(output.stdout).unwrap()
    };
    let output = run(&[]);
    assert!(output.starts_with('('));
    let result = notation::parse(&output).unwrap();
    assert_eq!(result["values"]["timeout-ms"], 120_000);
    assert_eq!(result["values"]["prompt"], "[REDACTED]");
    assert_eq!(
        serde_json::from_str::<Value>(&run(&["--format", "json"])).unwrap(),
        result
    );
}
