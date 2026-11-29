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

const CODEX_ROUTER_OVERRIDES: [&str; 5] = [
    r#"model_provider="agent_commander_gateway""#,
    r#"model_providers.agent_commander_gateway.name="agent-commander gateway""#,
    r#"model_providers.agent_commander_gateway.base_url="https://router.example/api/services/codex/v1""#,
    r#"model_providers.agent_commander_gateway.env_key="ROUTER_TOKEN""#,
    r#"model_providers.agent_commander_gateway.wire_api="responses""#,
];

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
fn gateway_capability_is_reported_for_claude_and_codex_only() {
    for tool in ["claude", "codex", "opencode", "agent", "gemini", "qwen"] {
        assert_eq!(
            launch_capabilities(tool).gateway,
            matches!(tool, "claude" | "codex"),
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

#[test]
fn codex_maps_the_gateway_to_a_custom_model_provider() {
    let args = codex::build_args(&codex::CodexBuildOptions {
        prompt: Some("hi".into()),
        launch: LaunchOptions {
            gateway: Some(router()),
            ..Default::default()
        },
        ..Default::default()
    });
    let overrides: Vec<&str> = args
        .windows(2)
        .filter(|pair| pair[0] == "-c")
        .map(|pair| pair[1].as_str())
        .collect();
    assert_eq!(overrides, CODEX_ROUTER_OVERRIDES);
    assert_eq!(
        codex_gateway_overrides("http://127.0.0.1:8080/v1", "GW_TOKEN")[2],
        r#"model_providers.agent_commander_gateway.base_url="http://127.0.0.1:8080/v1""#
    );
}

#[test]
fn router_preset_derives_each_tool_path_and_strips_trailing_slashes() {
    assert_eq!(
        ROUTER_SERVICE_PATHS,
        [
            ("claude", "/api/services/anthropic"),
            ("codex", "/api/services/codex/v1")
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
    for tool in ["gemini", "qwen", "opencode", "agent"] {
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
                "Tool \"{tool}\" does not support an API gateway (--gateway-base-url / --gateway-router). Choose one of: claude, codex; or omit the option."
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
        }
    );
}

#[test]
fn docker_isolation_forwards_only_the_token_variable_name() {
    let mut options = command("codex", router());
    options.isolation = "docker".into();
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
}

#[test]
fn start_agent_dry_run_prints_the_gateway_mapping() {
    let run = |tool: &str| {
        Command::new(env!("CARGO_BIN_EXE_start-agent"))
            .args(["--working-directory", ".", "--prompt", "hi", "--dry-run"])
            .args(["--gateway-router", "https://router.example"])
            .args(["--gateway-token-env", "ROUTER_TOKEN", "--tool", tool])
            .env("ROUTER_TOKEN", "sk-cli")
            .output()
            .unwrap()
    };
    let codex = run("codex");
    let stdout = String::from_utf8_lossy(&codex.stdout);
    assert!(codex.status.success(), "{codex:?}");
    assert!(
        stdout.contains("agent_commander_gateway.env_key"),
        "{stdout}"
    );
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
