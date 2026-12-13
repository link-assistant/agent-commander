use agent_commander::{
    agent, build_agent_command, escape_arg, launch_capabilities, parse_start_agent_args,
    AgentCommandOptions, AgentOptions, AgentStartOptions, GatewayOptions, LaunchOptions,
};

const TOOLS: [&str; 6] = ["claude", "codex", "opencode", "agent", "gemini", "qwen"];

#[test]
fn cli_and_command_builders_expose_the_typed_web_switch() {
    let parse = |values: &[&str]| {
        parse_start_agent_args(
            &values
                .iter()
                .map(|value| (*value).to_owned())
                .collect::<Vec<_>>(),
        )
    };
    let parsed = parse(&["--input-file", "a", "--input-file=b", "--no-web-access"]);
    assert_eq!(parsed.input_files, ["a", "b"]);
    assert_eq!(parsed.web_access, Some(false));
    assert_eq!(parse(&["--web-access"]).web_access, Some(true));
    assert_eq!(parse(&[]).web_access, None);

    for tool in TOOLS {
        assert!(launch_capabilities(tool).input_files, "{tool}");
        assert_eq!(
            launch_capabilities(tool).web_access,
            matches!(tool, "claude" | "codex" | "opencode" | "agent"),
        );
    }

    let command = |tool: &str, web_access| {
        build_agent_command(&AgentCommandOptions {
            tool: tool.into(),
            working_directory: ".".into(),
            read_only: true,
            launch: LaunchOptions {
                web_access,
                gateway: (tool == "codex").then(|| {
                    GatewayOptions::with_base_url("http://127.0.0.1:8080/v1", "TEST_TOKEN")
                }),
                ..Default::default()
            },
            ..Default::default()
        })
    };
    assert!(!command("codex", None).contains("web_search"));
    assert!(command("codex", Some(true)).contains("supports_standalone_web_search=true"));
    assert!(command("codex", Some(false)).contains("disabled"));
    assert!(command("claude", Some(true)).contains("--allowedTools WebSearch,WebFetch"));
    assert!(command("claude", Some(false)).contains("--disallowedTools WebSearch,WebFetch"));
    assert!(command("agent", Some(false)).contains("--disable-tools webfetch,websearch"));
    assert!(command("opencode", Some(true)).contains("OPENCODE_ENABLE_EXA=true"));
    let policy = command("opencode", Some(false));
    assert!(policy.contains("edit") && policy.contains("webfetch") && policy.contains("websearch"));
}

#[test]
fn claude_composes_web_access_with_native_tool_options() {
    use agent_commander::tools::claude::{build_args, ClaudeBuildOptions};

    let args = |web_access, extra: &[&str]| {
        build_args(&ClaudeBuildOptions {
            extra_args: extra.iter().map(|value| (*value).to_owned()).collect(),
            launch: LaunchOptions {
                web_access,
                ..Default::default()
            },
            ..Default::default()
        })
    };
    for extra in [&["--tools", ""][..], &["--tools="]] {
        assert_eq!(&args(Some(false), extra)[1..], extra);
        assert_eq!(&args(None, extra)[1..], extra);
    }
    assert_eq!(
        &args(
            Some(false),
            &[
                "--disallowed-tools=Bash(git log *)",
                "Edit",
                "--verbose",
                "--disallowedTools",
                "Read",
                "--tools",
                "WebFetch,Bash",
            ],
        )[1..],
        [
            "--verbose",
            "--tools",
            "WebFetch,Bash",
            "--disallowedTools",
            "Bash(git log *)",
            "Edit",
            "Read",
            "WebSearch,WebFetch",
        ]
    );
    assert_eq!(
        &args(
            Some(true),
            &[
                "--tools=Read,WebFetch",
                "WebSearch",
                "--disallowed-tools",
                "Bash(git *)",
                "--allowed-tools=Read",
            ],
        )[1..],
        [
            "--tools=Read,WebFetch",
            "WebSearch",
            "--allowedTools",
            "Read",
            "WebSearch,WebFetch",
            "--disallowedTools",
            "Bash(git *)",
        ]
    );
    assert!(args(Some(true), &["--tools", "default"]).contains(&"--allowedTools".into()));
    assert_eq!(
        &args(Some(false), &["--disallowedTools", "Bash", "--", "--tools"])[1..],
        [
            "--disallowedTools",
            "Bash",
            "WebSearch,WebFetch",
            "--",
            "--tools"
        ]
    );
}

#[tokio::test]
async fn unsupported_and_invalid_inputs_fail_before_launch() {
    let cases = [
        ("other", vec!["a".into()], None, "input_files"),
        ("claude", vec![".".into()], None, "regular files"),
        ("gemini", Vec::new(), Some(true), "web_access"),
        ("qwen", Vec::new(), Some(false), "web_access"),
        ("other", Vec::new(), Some(false), "web_access"),
    ];
    for (tool, input_files, web_access, expected) in cases {
        let mut controller = agent(AgentOptions {
            tool: tool.into(),
            working_directory: ".".into(),
            launch: LaunchOptions {
                input_files,
                web_access,
                ..Default::default()
            },
            ..Default::default()
        })
        .unwrap();
        let error = controller
            .start(AgentStartOptions::default())
            .await
            .unwrap_err();
        assert!(error.contains(expected), "{error}");
    }
    for isolation in ["none", "screen"] {
        let mut controller = agent(AgentOptions {
            tool: "claude".into(),
            isolation: isolation.into(),
            screen_name: Some("input-test".into()),
            working_directory: ".".into(),
            read_only: true,
            launch: LaunchOptions {
                input_files: vec!["a".into()],
                ..Default::default()
            },
            ..Default::default()
        })
        .unwrap();
        let error = controller
            .start(AgentStartOptions::default())
            .await
            .unwrap_err();
        assert!(error.contains("input_files with read_only requires Docker isolation"));
    }
    let mut resumed = agent(AgentOptions {
        tool: "opencode".into(),
        working_directory: ".".into(),
        resume: Some("session-id".into()),
        launch: LaunchOptions {
            web_access: Some(false),
            ..Default::default()
        },
        ..Default::default()
    })
    .unwrap();
    let error = resumed
        .start(AgentStartOptions::default())
        .await
        .unwrap_err();
    assert!(error.contains("OpenCode cannot enforce web_access when resuming"));
}

#[test]
fn docker_read_only_input_mount_excludes_the_original_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = std::path::absolute(temp.path()).unwrap().join("host work");
    let inputs = workspace.join("private").join("inputs");
    let workspace = workspace.to_str().unwrap();
    let inputs = inputs.to_str().unwrap();
    let command = build_agent_command(&AgentCommandOptions {
        tool: "claude".into(),
        working_directory: workspace.into(),
        read_only: true,
        isolation: "docker".into(),
        docker: agent_commander::DockerOptions {
            image: Some("example/tool:1".into()),
            ..Default::default()
        },
        launch: LaunchOptions {
            input_directory: Some(inputs.into()),
            ..Default::default()
        },
        ..Default::default()
    });
    let input_mount = escape_arg(&format!("{inputs}:{inputs}:ro"));
    let workspace_mount = escape_arg(&format!("{workspace}:{workspace}"));
    assert!(
        command.contains(&format!(" -v {input_mount} ")),
        "{command}"
    );
    assert!(
        !command.contains(&format!(" -v {workspace_mount} ")),
        "{command}"
    );
}

#[cfg(unix)]
mod native {
    use super::*;
    use agent_commander::{AgentStopOptions, CodexTokenPrice};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    fn fake_tool(dir: &Path, script: &str) -> String {
        let path = dir.join("fake-tool");
        fs::write(&path, format!("#!/bin/bash\nset -eu\n{script}")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        path.to_string_lossy().into_owned()
    }

    #[tokio::test]
    async fn opencode_checks_web_policy_before_sending_the_prompt() {
        let directory = tempfile::tempdir().unwrap();
        let executable = fake_tool(
            directory.path(),
            r#"
if [[ "$1" == debug && "$2" == config ]]; then
  printf '{"permission":%s,"agent":%s}' "$OPENCODE_PERMISSION" "$MOCK_AGENTS"
  exit
fi
cat > prompt-received
"#,
        );
        let run = |agents: &str| {
            agent(AgentOptions {
                tool: "opencode".into(),
                working_directory: directory.path().display().to_string(),
                executable: Some(executable.clone()),
                prompt: Some("Review the inputs".into()),
                extra_env: vec![("MOCK_AGENTS".into(), agents.into())],
                launch: LaunchOptions {
                    web_access: Some(false),
                    ..Default::default()
                },
                ..Default::default()
            })
            .unwrap()
        };
        let mut conflicting = run(r#"{"build":{"permission":{"web*":"allow"}}}"#);
        let error = conflicting
            .start(AgentStartOptions::default())
            .await
            .unwrap_err();
        assert!(error.contains("OpenCode agent \"build\" overrides web_access"));
        let received = directory.path().join("prompt-received");
        assert!(!received.exists());
        let mut allowed = run(r#"{"build":{"permission":{"web*":"deny","edit":"allow"}}}"#);
        allowed.start(AgentStartOptions::default()).await.unwrap();
        assert_eq!(
            allowed
                .stop(AgentStopOptions::default())
                .await
                .unwrap()
                .exit_code,
            Some(0)
        );
        assert_eq!(fs::read_to_string(received).unwrap(), "Review the inputs");
    }

    #[tokio::test]
    async fn codex_estimates_cost_and_keeps_unknown_usage_unpriced() {
        let directory = tempfile::tempdir().unwrap();
        let executable = fake_tool(
            directory.path(),
            r#"
printf '%s\n' '{"type":"thread.started","thread_id":"thread-options"}'
if [[ -n "$MOCK_USAGE" ]]; then printf '%s\n' "$MOCK_USAGE"; fi
"#,
        );
        let price = CodexTokenPrice {
            input: 4.0,
            cached_input: 1.0,
            output: 12.0,
        };
        let usage = r#"{"type":"turn.completed","usage":{"input_tokens":1000000,"cached_input_tokens":250000,"output_tokens":100000,"reasoning_output_tokens":20000}}"#;
        for (model, record, expected) in [
            ("gateway/example", usage, Some(4.45)),
            ("unknown", usage, None),
            ("gateway/example", "", None),
            (
                "gateway/example",
                r#"{"type":"turn.completed","usage":{"input_tokens":0,"output_tokens":0}}"#,
                Some(0.0),
            ),
        ] {
            let mut controller = agent(AgentOptions {
                tool: "codex".into(),
                working_directory: directory.path().display().to_string(),
                executable: Some(executable.clone()),
                prompt: Some("go".into()),
                model: Some(model.into()),
                json: true,
                pricing: [("gateway/example".into(), price)].into(),
                extra_env: vec![("MOCK_USAGE".into(), record.into())],
                ..Default::default()
            })
            .unwrap();
            controller
                .start(AgentStartOptions::default())
                .await
                .unwrap();
            let metadata = controller
                .stop(AgentStopOptions::default())
                .await
                .unwrap()
                .metadata;
            if let Some(expected) = expected {
                let info = metadata.pricing_info.unwrap();
                assert!((info.total_cost_usd - expected).abs() < 1e-10);
                assert_eq!(info.source, "token-estimate");
                assert_eq!(metadata.public_pricing_estimate, Some(info.total_cost_usd));
            } else {
                assert!(metadata.pricing_info.is_none());
                assert!(metadata.public_pricing_estimate.is_none());
            }
        }
    }

    #[tokio::test]
    async fn each_tool_receives_private_copies_a_pdf_text_copy_and_a_manifest() {
        let directory = tempfile::tempdir().unwrap();
        let dir = directory.path();
        let pdf = include_bytes!("fixtures/input-document.pdf");
        fs::create_dir(dir.join("other")).unwrap();
        fs::write(dir.join("résumé.json"), "{}").unwrap();
        fs::write(dir.join("other/résumé.json"), "{\"duplicate\":true}").unwrap();
        fs::write(dir.join("picture.png"), "image data").unwrap();
        fs::write(dir.join("document.pdf"), pdf).unwrap();
        fs::write(dir.join("caller-prompt"), "Review the inputs").unwrap();
        let executable = fake_tool(
            dir,
            r#"
printf '%s\0' "$@" > argv
cat > prompt-received
printf '%s\n' '{"type":"result","subtype":"success","result":"ok"}'
"#,
        );
        let files = [
            "résumé.json",
            "other/résumé.json",
            "picture.png",
            "document.pdf",
        ];
        for tool in TOOLS {
            let mut controller = agent(AgentOptions {
                tool: tool.into(),
                working_directory: dir.display().to_string(),
                prompt_file: Some("caller-prompt".into()),
                executable: Some(executable.clone()),
                json: true,
                launch: LaunchOptions {
                    input_files: files.iter().map(|file| (*file).into()).collect(),
                    ..Default::default()
                },
                ..Default::default()
            })
            .unwrap();
            controller
                .start(AgentStartOptions::default())
                .await
                .unwrap();
            let input_directory = fs::read_dir(dir)
                .unwrap()
                .filter_map(Result::ok)
                .map(|entry| entry.path().join("inputs"))
                .find(|path| path.is_dir())
                .unwrap();
            assert_eq!(
                fs::metadata(&input_directory).unwrap().permissions().mode() & 0o777,
                0o500
            );
            let staged = [
                "résumé.json",
                "2-résumé.json",
                "picture.png",
                "document.pdf",
            ];
            for (file, copy) in files.iter().zip(staged) {
                let copy = input_directory.join(copy);
                assert_eq!(
                    fs::metadata(&copy).unwrap().permissions().mode() & 0o777,
                    0o400
                );
                assert_eq!(fs::read(copy).unwrap(), fs::read(dir.join(file)).unwrap());
            }
            let pdf_text = input_directory.join("document.pdf.txt");
            assert!(fs::read_to_string(&pdf_text)
                .unwrap()
                .contains("Portable PDF text"));
            assert_eq!(
                controller
                    .stop(AgentStopOptions::default())
                    .await
                    .unwrap()
                    .exit_code,
                Some(0),
                "{tool}"
            );
            let prompt = fs::read_to_string(dir.join("prompt-received")).unwrap();
            assert!(prompt.starts_with("Review the inputs\n\nRead-only input files"));
            for name in staged {
                assert!(
                    prompt.contains(&format!("\"{}\"", input_directory.join(name).display())),
                    "{prompt}"
                );
            }
            assert!(prompt.contains(&format!("PDF text: \"{}\"", pdf_text.display())));
            let recorded = fs::read_to_string(dir.join("argv")).unwrap();
            let args = recorded.split('\0').collect::<Vec<_>>();
            match tool {
                "codex" => {
                    let images = args
                        .windows(2)
                        .filter(|pair| pair[0] == "--image")
                        .collect::<Vec<_>>();
                    assert_eq!(images.len(), 1);
                    assert_eq!(
                        images[0][1],
                        input_directory.join("picture.png").to_str().unwrap()
                    );
                }
                "claude" => {
                    assert!(args.windows(2).any(|pair| pair[0] == "--add-dir"
                        && pair[1] == input_directory.to_str().unwrap()));
                }
                "opencode" => assert_eq!(
                    args.iter().filter(|arg| **arg == "--file").count(),
                    files.len()
                ),
                _ => {}
            }
            assert!(!input_directory.exists(), "{tool}");
        }
        assert_eq!(
            fs::read_to_string(dir.join("caller-prompt")).unwrap(),
            "Review the inputs"
        );
    }

    #[tokio::test]
    async fn oversized_claude_schema_fails_before_exec_and_boundary_succeeds() {
        let directory = tempfile::tempdir().unwrap();
        let dir = directory.path();
        let executable = fake_tool(
            dir,
            r#"
while [ $# -gt 0 ]; do
  if [[ "$1" == "--json-schema" ]]; then
    printf '%s' "$2" | wc -c > schema-bytes
    shift
  fi
  shift
done
"#,
        );
        let limit = 131_071;
        let schema = |size| {
            let empty = r#"{"type":"object","description":""}"#;
            let padding = size - empty.len();
            format!(
                r#"{{"type":"object","description":"{}{}"}}"#,
                "é".repeat(padding / 2),
                "x".repeat(padding % 2)
            )
        };
        let options = AgentOptions {
            tool: "claude".into(),
            working_directory: dir.display().to_string(),
            executable: Some(executable),
            prompt: Some("go".into()),
            ..Default::default()
        };
        let mut controller = agent(AgentOptions {
            launch: LaunchOptions {
                json_schema: Some(schema(limit + 1)),
                ..Default::default()
            },
            ..options.clone()
        })
        .unwrap();
        let error = controller
            .start(AgentStartOptions::default())
            .await
            .unwrap_err();
        assert!(
            error.contains("json_schema_too_large")
                && error.contains("131072 bytes before compaction")
                && error.contains("131072 bytes after compaction")
                && error.contains("$defs/$ref"),
            "{error}"
        );
        assert!(!dir.join("schema-bytes").exists());
        fs::write(dir.join("schema.json"), format!("{}\n\n", schema(limit))).unwrap();
        let mut controller = agent(AgentOptions {
            launch: LaunchOptions {
                json_schema_file: Some("schema.json".into()),
                ..Default::default()
            },
            ..options
        })
        .unwrap();
        controller
            .start(AgentStartOptions::default())
            .await
            .unwrap();
        assert_eq!(
            controller
                .stop(AgentStopOptions::default())
                .await
                .unwrap()
                .exit_code,
            Some(0)
        );
        assert_eq!(
            fs::read_to_string(dir.join("schema-bytes")).unwrap().trim(),
            limit.to_string()
        );
    }

    #[tokio::test]
    async fn claude_starts_tool_less_when_web_access_is_disabled() {
        let directory = tempfile::tempdir().unwrap();
        let dir = directory.path();
        let executable = fake_tool(dir, r#"printf '%s\0' "$@" > argv"#);
        let options = AgentOptions {
            tool: "claude".into(),
            working_directory: dir.display().to_string(),
            executable: Some(executable),
            prompt: Some("go".into()),
            ..Default::default()
        };
        for extra in [
            &["--tools", ""][..],
            &["--tools", "Read,WebSearch"],
            &["--disallowedTools", "Bash,WebFetch(domain:example.com)"],
            &["--disallowed-tools=Web*"],
        ] {
            let mut online = agent(AgentOptions {
                extra_args: extra.iter().map(|value| (*value).to_owned()).collect(),
                launch: LaunchOptions {
                    web_access: Some(true),
                    ..Default::default()
                },
                ..options.clone()
            })
            .unwrap();
            let error = online
                .start(AgentStartOptions::default())
                .await
                .unwrap_err();
            assert!(error.contains("web_access conflicts"), "{error}");
        }
        assert!(!dir.join("argv").exists());
        let mut offline = agent(AgentOptions {
            extra_args: vec!["--tools".into(), String::new()],
            launch: LaunchOptions {
                web_access: Some(false),
                ..Default::default()
            },
            ..options
        })
        .unwrap();
        offline.start(AgentStartOptions::default()).await.unwrap();
        assert_eq!(
            offline
                .stop(AgentStopOptions::default())
                .await
                .unwrap()
                .exit_code,
            Some(0)
        );
        let output = fs::read_to_string(dir.join("argv")).unwrap();
        let args: Vec<_> = output.split_terminator('\0').collect();
        assert_eq!(&args[args.len() - 2..], ["--tools", ""]);
        assert!(!output.contains("WebSearch") && !output.contains("WebFetch"));
    }

    #[tokio::test]
    async fn claude_launches_with_losslessly_compacted_schemas() {
        use serde_json::{json, Value};

        fn expand(value: &mut Value, defs: &Value) {
            if let Some(name) = value
                .get("$ref")
                .and_then(Value::as_str)
                .and_then(|reference| reference.strip_prefix("#/$defs/"))
                .filter(|name| *name != "shared1")
            {
                *value = defs.get(name).expect("added definition").clone();
            }
            if let Some(children) = value.as_object_mut() {
                for child in children.values_mut() {
                    expand(child, defs);
                }
            } else if let Some(children) = value.as_array_mut() {
                for child in children {
                    expand(child, defs);
                }
            }
        }

        let directory = tempfile::tempdir().unwrap();
        let dir = directory.path();
        let executable = fake_tool(
            dir,
            r#"
while [ $# -gt 0 ]; do
  if [[ "$1" == "--json-schema" ]]; then
    printf '%s' "$2" > argv-schema.json
    exit
  fi
  shift
done
"#,
        );
        let leaf = json!({"enum": [format!("東京{}", "é".repeat(9100)), "second"]});
        let repeated = json!({
            "type": "object", "additionalProperties": false,
            "properties": {"a/b~c": leaf, "second": leaf, "third": {"$ref": "#/$defs/shared1"}}
        });
        let mut original = json!({
            "type": "object",
            "$defs": {"shared1": {"type": "boolean"}},
            "properties": {
                "pinned": repeated,
                "referencesPinned": {"$ref": "#/properties/pinned/properties/a~1b~0%63"},
                "instance": {"const": {"properties": {"embedded": repeated}}}
            }
        });
        for index in 0..5 {
            original["properties"][format!("copy{index}")] = repeated.clone();
        }
        let input = original.to_string();
        assert!(input.len() > 131_071);
        fs::write(dir.join("input-schema.json"), &input).unwrap();
        let options = AgentOptions {
            tool: "claude".into(),
            working_directory: dir.display().to_string(),
            executable: Some(executable),
            prompt: Some("go".into()),
            ..Default::default()
        };
        for launch in [
            LaunchOptions {
                json_schema: Some(input.clone()),
                ..Default::default()
            },
            LaunchOptions {
                json_schema_file: Some("input-schema.json".into()),
                ..Default::default()
            },
        ] {
            let mut run = agent(AgentOptions {
                launch,
                ..options.clone()
            })
            .unwrap();
            run.start(AgentStartOptions::default()).await.unwrap();
            assert_eq!(
                run.stop(AgentStopOptions::default())
                    .await
                    .unwrap()
                    .exit_code,
                Some(0)
            );
            let text = fs::read_to_string(dir.join("argv-schema.json")).unwrap();
            assert!(text.len() <= 131_071);
            let mut output: Value = serde_json::from_str(&text).unwrap();
            let defs = output["$defs"].clone();
            assert_eq!(defs["shared1"], original["$defs"]["shared1"]);
            assert_eq!(output["properties"]["pinned"]["properties"]["a/b~c"], leaf);
            assert_eq!(
                output["properties"]["instance"],
                original["properties"]["instance"]
            );
            output["$defs"] = json!({"shared1": defs["shared1"]});
            expand(&mut output, &defs);
            assert_eq!(output, original);
        }
        assert_eq!(
            fs::read_to_string(dir.join("input-schema.json")).unwrap(),
            input
        );
    }
}
