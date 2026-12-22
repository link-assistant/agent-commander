use agent_commander::{
    build_agent_command,
    tools::{get_tool, is_tool_supported, list_tools, ToolRegistry},
    tui::{build_agent_tui_launch, AgentTuiOptions},
    AgentCommandOptions,
};

#[test]
fn separate_pi_launch_modes() {
    assert!(is_tool_supported("pi") && list_tools().contains(&"pi"));
    assert!(get_tool("pi").unwrap().supports_json_output());
    assert_eq!(ToolRegistry::new().get("pi").unwrap().executable(), "pi");
    let mut options = AgentCommandOptions {
        tool: "pi".into(),
        working_directory: ".".into(),
        ..Default::default()
    };
    options.prompt = Some("hi".into());
    assert!(build_agent_command(&options).contains("pi --print hi"));
    options.json = true;
    assert!(build_agent_command(&options).contains("pi --mode json hi"));
    let launch = build_agent_tui_launch(&AgentTuiOptions {
        tool: "pi".into(),
        model: Some("vendor/model".into()),
        working_directory: ".".into(),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(launch.args, ["--model", "vendor/model"]);
}

#[cfg(unix)]
#[tokio::test]
async fn isolated_pi_gateway_stream() {
    use agent_commander::{agent, AgentOptions, GatewayOptions, LaunchOptions};
    use std::{fs, os::unix::fs::PermissionsExt, path::Path};
    let dir = tempfile::tempdir().unwrap();
    let executable = dir.path().join("pi");
    fs::write(&executable, include_str!("fixtures/pi.sh")).unwrap();
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
    for scenario in ["success", "retry", "error", "exit"] {
        let cwd = dir.path().display().to_string();
        let mut controller = agent(AgentOptions {
            tool: "pi".into(),
            working_directory: cwd.clone(),
            prompt: Some("hi".into()),
            json: true,
            model: Some("vendor/model".into()),
            executable: Some(executable.display().to_string()),
            extra_env: vec![
                ("ROUTER_TOKEN".into(), "synthetic-secret".into()),
                ("SCENARIO".into(), scenario.into()),
                ("PI_CODING_AGENT_DIR".into(), cwd),
            ],
            launch: LaunchOptions {
                gateway: Some(GatewayOptions::with_router(
                    "https://router.example",
                    "ROUTER_TOKEN",
                )),
                ..Default::default()
            },
            ..Default::default()
        })
        .unwrap();
        controller.start(Default::default()).await.unwrap();
        let result = controller.stop(Default::default()).await.unwrap();
        assert_eq!(
            result.session_id.as_deref(),
            Some("pi-session"),
            "{}",
            result.plain_output
        );
        assert_eq!(result.metadata.success, scenario == "success", "{scenario}");
        assert!(!Path::new(&fs::read_to_string(dir.path().join("directory")).unwrap()).exists());
        let config: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.path().join("observed.json")).unwrap()).unwrap();
        assert_eq!(
            config["providers"]["agent_commander_gateway"],
            serde_json::json!({"api":"openai-completions","apiKey":"$ROUTER_TOKEN","baseUrl":"https://router.example/api/services/openai/v1","models":[{"id":"vendor/model"}]})
        );
    }
}
