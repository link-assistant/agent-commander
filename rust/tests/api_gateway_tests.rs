//! The API gateway launch option (issue #65): route claude or codex through
//! a gateway such as link-assistant/router by base URL and the name of the
//! variable holding the token; the token value never reaches argv.

use agent_commander::tools::codex;
use agent_commander::{
    agent, build_agent_command, build_child_environment_passing, claude_gateway_settings,
    codex_gateway_overrides, launch_capabilities, normalize_gateway, parse_start_agent_args,
    resolve_gateway, validate_start_agent_options, AgentCommandOptions, AgentOptions,
    AgentStartOptions, GatewayOptions, InheritEnv, LaunchOptions, ROUTER_SERVICE_PATHS,
};
use std::process::Command;

const CODEX_ROUTER_OVERRIDES: [&str; 6] = [
    r#"model_provider="agent_commander_gateway""#,
    r#"model_providers.agent_commander_gateway.name="agent-commander gateway""#,
    r#"model_providers.agent_commander_gateway.base_url="https://router.example/api/services/codex/v1""#,
    r#"model_providers.agent_commander_gateway.env_key="ROUTER_TOKEN""#,
    r#"model_providers.agent_commander_gateway.wire_api="responses""#,
    // link-assistant/router serves POST <base_url>/alpha/search (issue #74).
    STANDALONE_SEARCH,
];

const STANDALONE_SEARCH: &str =
    "model_providers.agent_commander_gateway.supports_standalone_web_search=true";

fn router() -> GatewayOptions {
    GatewayOptions::with_router("https://router.example/", "ROUTER_TOKEN")
}

fn command(tool: &str, gateway: GatewayOptions) -> AgentCommandOptions {
    AgentCommandOptions {
        tool: tool.into(),
        working_directory: "/tmp".into(),
        prompt: Some("hi".into()),
        launch: LaunchOptions {
            gateway: Some(gateway),
            ..Default::default()
        },
        ..Default::default()
    }
}

fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
    items
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect()
}

#[test]
fn gateway_capability_is_reported_for_all_mapped_tools() {
    for tool in ["claude", "codex", "opencode", "agent", "gemini", "qwen"] {
        assert_eq!(
            launch_capabilities(tool).gateway,
            matches!(tool, "claude" | "codex" | "agent" | "opencode"),
            "{tool}"
        );
    }
}

#[test]
fn claude_maps_the_gateway_to_base_url_and_api_key_helper() {
    let built = build_agent_command(&command("claude", router()));
    assert!(
        built.contains(
            "env -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY -u CLAUDE_CODE_USE_BEDROCK -u CLAUDE_CODE_USE_VERTEX -u CLAUDE_CODE_USE_FOUNDRY ANTHROPIC_BASE_URL=https://router.example/api/services/anthropic claude --settings "
        ),
        "{built}"
    );
    assert_eq!(
        claude_gateway_settings("ROUTER_TOKEN"),
        r#"{"apiKeyHelper":"printenv ROUTER_TOKEN"}"#
    );
    // The token variable itself is never unset.
    let own = build_agent_command(&command(
        "claude",
        GatewayOptions::with_base_url("http://127.0.0.1:8080", "ANTHROPIC_API_KEY"),
    ));
    assert!(!own.contains("-u ANTHROPIC_API_KEY"), "{own}");
    assert!(own.contains("-u ANTHROPIC_AUTH_TOKEN"), "{own}");
    assert!(
        own.contains("ANTHROPIC_BASE_URL=http://127.0.0.1:8080 claude"),
        "{own}"
    );
}

fn codex_overrides(gateway: GatewayOptions) -> Vec<String> {
    let args = codex::build_args(&codex::CodexBuildOptions {
        prompt: Some("hi".into()),
        launch: LaunchOptions {
            gateway: Some(gateway),
            ..Default::default()
        },
        ..Default::default()
    });
    args.windows(2)
        .filter(|pair| pair[0] == "-c")
        .map(|pair| pair[1].clone())
        .collect()
}

#[test]
fn codex_maps_the_gateway_to_a_custom_model_provider() {
    assert_eq!(codex_overrides(router()), CODEX_ROUTER_OVERRIDES);
    assert_eq!(
        codex_gateway_overrides("http://127.0.0.1:8080/v1", "GW_TOKEN", false)[2],
        r#"model_providers.agent_commander_gateway.base_url="http://127.0.0.1:8080/v1""#
    );
}

#[test]
fn codex_gateway_declares_standalone_web_search_for_the_router() {
    // Issue #74: Codex 0.172 sends no hosted web_search tool to a Responses
    // Lite model and installs web.run only for a provider declaring
    // standalone search.
    let has_search = |gateway| {
        codex_overrides(gateway)
            .iter()
            .any(|o| o == STANDALONE_SEARCH)
    };
    assert!(has_search(router()));
    assert!(!has_search(router().with_standalone_web_search(false)));
    // A plain base URL may not serve alpha/search, so it is opt-in there.
    let base_url = GatewayOptions::with_base_url("https://gw.example/v1", "T");
    assert!(!codex_overrides(base_url.clone())
        .iter()
        .any(|o| o.contains("supports_standalone_web_search")));
    assert!(has_search(base_url.with_standalone_web_search(true)));
    assert!(!codex_gateway_overrides("https://gw", "T", false)
        .iter()
        .any(|o| o == STANDALONE_SEARCH));
    // Claude has no such provider setting; the option changes nothing there.
    assert_eq!(
        build_agent_command(&command("claude", router())),
        build_agent_command(&command(
            "claude",
            router().with_standalone_web_search(false)
        ))
    );
}

#[test]
fn router_preset_derives_each_tool_path_and_strips_trailing_slashes() {
    assert_eq!(
        ROUTER_SERVICE_PATHS,
        [
            ("claude", "/api/services/anthropic"),
            ("codex", "/api/services/codex/v1"),
            ("agent", "/api/services/openai/v1"),
            ("opencode", "/api/services/openai/v1"),
            ("pi", "/api/services/openai/v1")
        ]
    );
    assert_eq!(
        resolve_gateway(&router(), "claude").unwrap(),
        (
            "https://router.example/api/services/anthropic".to_string(),
            "ROUTER_TOKEN".to_string()
        )
    );
    assert_eq!(
        resolve_gateway(
            &GatewayOptions::with_base_url("http://gw:8080/v1//", "T"),
            "codex"
        )
        .unwrap()
        .0,
        "http://gw:8080/v1"
    );
    assert!(resolve_gateway(&router(), "gemini")
        .unwrap_err()
        .contains("Tool \"gemini\" has no link-assistant/router service path"));
}

#[tokio::test]
async fn tools_without_a_gateway_mapping_reject_the_option_by_name() {
    for tool in ["gemini", "qwen"] {
        let mut controller = agent(AgentOptions {
            tool: tool.into(),
            working_directory: "/tmp".into(),
            prompt: Some("hi".into()),
            launch: LaunchOptions {
                gateway: Some(router()),
                ..Default::default()
            },
            ..Default::default()
        })
        .unwrap();
        let error = controller
            .start(AgentStartOptions {
                dry_run: true,
                ..Default::default()
            })
            .await
            .unwrap_err();
        assert_eq!(
            error,
            format!(
                "Tool \"{tool}\" does not support an API gateway (--gateway-base-url / --gateway-router). Choose one of: claude, codex, opencode, agent, pi; or omit the option."
            )
        );
    }
}

#[test]
fn gateway_validation_rejects_malformed_options() {
    let gateway = |base_url: Option<&str>, router: Option<&str>, token_env: &str| GatewayOptions {
        base_url: base_url.map(Into::into),
        router: router.map(Into::into),
        token_env: token_env.into(),
        standalone_web_search: None,
    };
    for (gateway, expected) in [
        (gateway(None, None, "T"), "exactly one of baseUrl"),
        (
            gateway(Some("https://a"), Some("https://b"), "T"),
            "exactly one of baseUrl",
        ),
        (
            gateway(Some("https://a"), None, ""),
            "must name an environment variable",
        ),
        (
            gateway(Some("https://a"), None, "BAD-NAME"),
            "must name an environment variable",
        ),
        (gateway(Some("ftp://a"), None, "T"), "http(s) URL"),
        (
            gateway(Some("https://u:p@a"), None, "T"),
            "without credentials",
        ),
        (gateway(Some("https://a/?key=s"), None, "T"), "query"),
        (
            gateway(None, Some("https://a/#x"), "T"),
            "gateway.router (--gateway-router)",
        ),
        (gateway(Some("https://a b"), None, "T"), "http(s) URL"),
        (gateway(Some("https:///path"), None, "T"), "http(s) URL"),
    ] {
        let error = normalize_gateway(&gateway, None).unwrap_err();
        assert!(error.contains(expected), "{error}");
    }
    assert_eq!(
        normalize_gateway(&router(), None).unwrap(),
        GatewayOptions {
            base_url: None,
            router: Some("https://router.example".into()),
            token_env: "ROUTER_TOKEN".into(),
            standalone_web_search: Some(true),
        }
    );
}

#[test]
fn docker_isolation_forwards_only_the_token_variable_name() {
    let mut options = command("codex", router());
    options.isolation = "docker".into();
    options.docker.image = Some("example/tool:1".into());
    options.container_name = Some("c1".into());
    let built = build_agent_command(&options);
    assert!(built.contains(" -e ROUTER_TOKEN "), "{built}");
    assert!(!built.contains("ROUTER_TOKEN="), "{built}");
}

#[test]
fn the_token_variable_is_inherited_even_when_inheritance_is_restricted() {
    let parent = pairs(&[("PATH", "/bin"), ("ROUTER_TOKEN", "tok"), ("OTHER", "x")]);
    let pass = vec!["ROUTER_TOKEN".to_string()];
    let env =
        build_child_environment_passing(parent.clone(), &InheritEnv::None, None, &pass, &[], &[])
            .unwrap();
    assert_eq!(env, pairs(&[("ROUTER_TOKEN", "tok")]));

    let explicit = pairs(&[("PATH", "/usr/bin"), ("ROUTER_TOKEN", "own")]);
    let env = build_child_environment_passing(
        parent.clone(),
        &InheritEnv::All,
        Some(&explicit),
        &pass,
        &[],
        &[],
    )
    .unwrap();
    assert_eq!(env, explicit);

    // An explicit extra_env still wins.
    let env = build_child_environment_passing(
        parent.clone(),
        &InheritEnv::Only(vec!["PATH".into()]),
        None,
        &pass,
        &[],
        &pairs(&[("ROUTER_TOKEN", "override")]),
    )
    .unwrap();
    assert_eq!(
        env,
        pairs(&[("PATH", "/bin"), ("ROUTER_TOKEN", "override")])
    );

    assert!(build_child_environment_passing(
        parent,
        &InheritEnv::All,
        None,
        &["bad-name".to_string()],
        &[],
        &[],
    )
    .is_err());
}

#[test]
fn start_agent_parses_and_validates_the_gateway_flags() {
    let args = |extra: &[&str]| {
        ["--tool", "codex", "--working-directory", "/tmp"]
            .iter()
            .chain(extra)
            .map(ToString::to_string)
            .collect::<Vec<_>>()
    };
    let parsed = parse_start_agent_args(&args(&[
        "--gateway-router",
        "https://router.example",
        "--gateway-token-env",
        "ROUTER_TOKEN",
    ]));
    assert_eq!(
        parsed.gateway,
        Some(GatewayOptions::with_router(
            "https://router.example",
            "ROUTER_TOKEN"
        ))
    );
    assert!(validate_start_agent_options(&parsed).valid);
    assert_eq!(parse_start_agent_args(&args(&[])).gateway, None);
    let missing_token = parse_start_agent_args(&args(&["--gateway-base-url", "https://gw/v1"]));
    let errors = validate_start_agent_options(&missing_token).errors;
    assert!(
        errors.iter().any(|e| e.contains("--gateway-token-env")),
        "{errors:?}"
    );
    let gateway_args = [
        "--gateway-base-url",
        "https://gw/v1",
        "--gateway-token-env",
        "T",
    ];
    let search = |extra: &[&str]| {
        let all: Vec<&str> = gateway_args.iter().chain(extra).copied().collect();
        parse_start_agent_args(&args(&all))
            .gateway
            .unwrap()
            .standalone_web_search
    };
    assert_eq!(search(&[]), None);
    assert_eq!(
        search(&["--gateway-standalone-web-search", "positional"]),
        Some(true)
    );
    assert_eq!(
        search(&[
            "--gateway-standalone-web-search",
            "--no-gateway-standalone-web-search"
        ]),
        Some(false)
    );
    let only_flag = parse_start_agent_args(&args(&["--gateway-standalone-web-search"]));
    let errors = validate_start_agent_options(&only_flag).errors;
    assert!(
        errors.iter().any(|e| e.contains("exactly one of baseUrl")),
        "{errors:?}"
    );
}

#[test]
fn start_agent_dry_run_prints_the_gateway_mapping() {
    let run_with = |tool: &str, extra: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_start-agent"))
            .args(["--working-directory", ".", "--prompt", "hi", "--dry-run"])
            .args(["--gateway-router", "https://router.example"])
            .args(["--gateway-token-env", "ROUTER_TOKEN", "--tool", tool])
            .args(extra)
            .env("ROUTER_TOKEN", "sk-cli")
            .output()
            .unwrap()
    };
    let run = |tool: &str| run_with(tool, &[]);
    let codex = run("codex");
    let stdout = String::from_utf8_lossy(&codex.stdout);
    assert!(codex.status.success(), "{codex:?}");
    assert!(
        stdout.contains("agent_commander_gateway.env_key"),
        "{stdout}"
    );
    assert!(
        stdout.contains("supports_standalone_web_search=true"),
        "{stdout}"
    );
    let no_search = run_with("codex", &["--no-gateway-standalone-web-search"]);
    assert!(no_search.status.success(), "{no_search:?}");
    assert!(!String::from_utf8_lossy(&no_search.stdout).contains("supports_standalone_web_search"));
    assert!(stdout.contains("router.example/api/services/codex/v1"));
    assert!(!stdout.contains("sk-cli"));
    let claude = run("claude");
    let stdout = String::from_utf8_lossy(&claude.stdout);
    assert!(claude.status.success(), "{claude:?}");
    assert!(
        stdout.contains("ANTHROPIC_BASE_URL=https://router.example/api/services/anthropic"),
        "{stdout}"
    );
    assert!(!stdout.contains("sk-cli"));
    let gemini = run("gemini");
    assert!(!gemini.status.success());
    assert!(String::from_utf8_lossy(&gemini.stderr)
        .contains("Tool \"gemini\" does not support an API gateway"));
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn the_gateway_token_reaches_the_tool_only_through_its_environment() {
    use agent_commander::AgentStopOptions;
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path();
    let token_env = "AGENT_COMMANDER_RUST_TEST_GATEWAY_TOKEN";
    std::env::set_var(token_env, "sk-gateway-secret");
    for tool in ["claude", "codex"] {
        let fake = out.join(tool);
        std::fs::write(
            &fake,
            format!(
                r#"#!/bin/bash
out={out:?}
tr '\0' ' ' < /proc/$PPID/cmdline > "$out/{tool}-shell-cmdline"
printf '%s\n' "$@" > "$out/{tool}-argv"
env > "$out/{tool}-env"
if [ "$1" = "--settings" ]; then
  helper=$(printf '%s' "$2" | sed -n 's/.*"apiKeyHelper":"\([^"]*\)".*/\1/p')
  $helper > "$out/{tool}-helper-token"
fi
printf '%s\n' '{{"type":"result","subtype":"success","session_id":"s","result":"ok"}}'
"#,
                out = out.display().to_string()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut controller = agent(AgentOptions {
            tool: tool.into(),
            working_directory: "/tmp".into(),
            prompt: Some("hi".into()),
            json: true,
            executable: Some(fake.display().to_string()),
            // The allowlist omits the token variable; it is passed anyway.
            inherit_env: InheritEnv::Only(vec!["PATH".into()]),
            // A direct key would take precedence over apiKeyHelper.
            extra_env: pairs(&[("ANTHROPIC_API_KEY", "sk-direct-key")]),
            launch: LaunchOptions {
                gateway: Some(GatewayOptions::with_router(
                    "https://router.example",
                    token_env,
                )),
                ..Default::default()
            },
            ..Default::default()
        })
        .unwrap();
        controller
            .start(AgentStartOptions {
                attached: false,
                ..Default::default()
            })
            .await
            .unwrap();
        controller.stop(AgentStopOptions::default()).await.unwrap();
    }

    let read = |name: &str| std::fs::read_to_string(out.join(name)).unwrap();
    for tool in ["claude", "codex"] {
        let shell = read(&format!("{tool}-shell-cmdline"));
        let argv = read(&format!("{tool}-argv"));
        let env = read(&format!("{tool}-env"));
        assert!(!shell.contains("sk-gateway-secret"), "{shell}");
        assert!(!argv.contains("sk-gateway-secret"), "{argv}");
        assert!(
            env.lines()
                .any(|line| line == format!("{token_env}=sk-gateway-secret")),
            "{env}"
        );
    }
    let claude_env = read("claude-env");
    assert!(claude_env
        .lines()
        .any(|line| line == "ANTHROPIC_BASE_URL=https://router.example/api/services/anthropic"));
    assert!(!claude_env.contains("ANTHROPIC_API_KEY="), "{claude_env}");
    assert_eq!(read("claude-helper-token").trim(), "sk-gateway-secret");
    let codex_argv = read("codex-argv");
    for overriding in CODEX_ROUTER_OVERRIDES {
        let expected = overriding.replace("ROUTER_TOKEN", token_env);
        assert!(
            codex_argv.lines().any(|line| line == expected),
            "{codex_argv}"
        );
    }
}

#[tokio::test]
async fn a_missing_gateway_token_fails_before_the_tool_starts() {
    let mut controller = agent(AgentOptions {
        tool: "codex".into(),
        working_directory: "/tmp".into(),
        prompt: Some("hi".into()),
        launch: LaunchOptions {
            gateway: Some(GatewayOptions::with_router(
                "https://router.example",
                "AGENT_COMMANDER_RUST_TEST_MISSING_TOKEN",
            )),
            ..Default::default()
        },
        ..Default::default()
    })
    .unwrap();
    let error = controller
        .start(AgentStartOptions {
            attached: false,
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert_eq!(
        error,
        "gateway.tokenEnv: environment variable AGENT_COMMANDER_RUST_TEST_MISSING_TOKEN is not set or empty"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn agent_and_opencode_receive_a_merged_gateway_provider() {
    use serde_json::{json, Value};
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let executable = dir.path().join("tool");
    let id = "agent_commander_gateway";
    let config = json!({
        "model": "vendor/model",
        "permission": {"edit": "deny"},
        "provider": {
            "existing": {"name": "Existing provider"},
            id: {
                "options": {"timeout": 2000},
                "models": {"vendor/model": {"name": "My model"}}
            }
        },
        "enabled_providers": ["existing"],
        "disabled_providers": [id, "disabled"]
    });
    for (tool, variable) in [
        ("agent", "LINK_ASSISTANT_AGENT_CONFIG_CONTENT"),
        ("opencode", "OPENCODE_CONFIG_CONTENT"),
    ] {
        std::fs::write(
            &executable,
            format!(
                "#!/bin/bash\n[ \"$ROUTER_TOKEN\" = synthetic-token ] || exit 6\nprintf '%s\\n' \"$*\"\nprintenv {variable}\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut controller = agent(AgentOptions {
            tool: tool.into(),
            working_directory: dir.path().to_str().unwrap().into(),
            prompt: Some("hi".into()),
            executable: Some(executable.to_str().unwrap().into()),
            extra_env: pairs(&[
                (variable, &config.to_string()),
                ("ROUTER_TOKEN", "synthetic-token"),
            ]),
            launch: LaunchOptions {
                gateway: Some(router()),
                ..Default::default()
            },
            ..Default::default()
        })
        .unwrap();
        controller
            .start(AgentStartOptions::default())
            .await
            .unwrap();
        let result = controller.stop(Default::default()).await.unwrap();
        assert_eq!(result.exit_code, Some(0), "{}", result.plain_output);
        let mut lines = result.plain_output.lines();
        assert!(lines
            .next()
            .unwrap()
            .contains("--model agent_commander_gateway/vendor/model"));
        assert!(!result
            .plain_output
            .lines()
            .next()
            .unwrap()
            .contains("synthetic-token"));
        let built: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(built["permission"], config["permission"]);
        assert_eq!(
            built["provider"]["existing"],
            config["provider"]["existing"]
        );
        assert_eq!(built["enabled_providers"], json!(["existing", id]));
        assert_eq!(built["disabled_providers"], json!(["disabled"]));
        assert_eq!(
            built["provider"][id],
            json!({
                "npm": "@ai-sdk/openai-compatible",
                "options": {
                    "baseURL": "https://router.example/api/services/openai/v1",
                    "apiKey": if tool == "agent" { "synthetic-token" } else { "{env:ROUTER_TOKEN}" },
                    "timeout": 2000
                },
                "models": config["provider"][id]["models"]
            })
        );
        let docker_command = build_agent_command(&AgentCommandOptions {
            isolation: "docker".into(),
            model: Some("vendor/model".into()),
            docker: agent_commander::DockerOptions {
                image: Some("example/tool:1".into()),
                ..Default::default()
            },
            ..command(tool, router())
        });
        assert!(docker_command.contains(&format!("-e {variable} ")));
        assert!(docker_command.contains("-e ROUTER_TOKEN "));
    }
}

#[test]
fn docker_cli_limits_and_tty_settings_are_preserved() {
    use agent_commander::DockerOptions;
    let cli = parse_start_agent_args(
        &[
            "--tool",
            "claude",
            "--working-directory",
            "/tmp/work dir",
            "--isolated",
            "docker",
            "--container-name",
            "probe",
            "--docker-image=example/claude:1",
            "--docker-network",
            "none",
            "--docker-memory",
            "512m",
            "--docker-cpus",
            "1.5",
            "--docker-arg=--label",
            "--docker-arg",
            "purpose=one run",
            "--docker-keep-container",
        ]
        .map(str::to_owned),
    );
    assert!(validate_start_agent_options(&cli).valid);
    let options = AgentCommandOptions {
        tool: "claude".into(),
        isolation: cli.isolation,
        working_directory: cli.working_directory.unwrap(),
        container_name: cli.container_name,
        docker: cli.docker,
        ..Default::default()
    };
    let unattended = build_agent_command(&options);
    assert!(unattended.contains("--network none --memory 512m --cpus 1.5"));
    assert!(unattended.contains(r#"--label "purpose=one run" -- example/claude:1 -c"#));
    for flag in [" -i ", " -t ", " -it ", " --rm "] {
        assert!(!unattended.contains(flag), "{unattended}");
    }
    let interactive = build_agent_command(&AgentCommandOptions {
        stream_input: true,
        docker_tty: true,
        docker: DockerOptions {
            keep_container: false,
            ..options.docker.clone()
        },
        ..options.clone()
    });
    assert!(interactive.contains(" --rm "));
    assert!(interactive.contains(" -i "));
    assert!(!interactive.contains(" -t "));
    let terminal = build_agent_command(&AgentCommandOptions {
        docker_tty: true,
        ..options
    });
    assert!(terminal.contains(" -t "));
}
