//! Tests for Agent controller

use agent_commander::{agent, AgentOptions, AgentStartOptions, AgentStopOptions};

#[cfg(not(target_os = "windows"))]
static PATH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(not(target_os = "windows"))]
struct PathGuard {
    previous_path: String,
    temp_dir: std::path::PathBuf,
}

#[cfg(not(target_os = "windows"))]
impl Drop for PathGuard {
    fn drop(&mut self) {
        std::env::set_var("PATH", &self.previous_path);
        let _ = std::fs::remove_dir_all(&self.temp_dir);
    }
}

#[test]
fn test_agent_throws_without_tool() {
    let options = AgentOptions {
        working_directory: "/tmp/test".to_string(),
        ..Default::default()
    };
    let result = agent(options);
    assert!(result.is_err());
    if let Err(e) = result {
        assert!(e.contains("tool is required"));
    }
}

#[test]
fn test_agent_throws_without_working_directory() {
    let options = AgentOptions {
        tool: "claude".to_string(),
        ..Default::default()
    };
    let result = agent(options);
    assert!(result.is_err());
    if let Err(e) = result {
        assert!(e.contains("working_directory is required"));
    }
}

#[test]
fn test_agent_throws_for_screen_without_name() {
    let options = AgentOptions {
        tool: "claude".to_string(),
        working_directory: "/tmp/test".to_string(),
        isolation: "screen".to_string(),
        ..Default::default()
    };
    let result = agent(options);
    assert!(result.is_err());
    if let Err(e) = result {
        assert!(e.contains("screen_name is required"));
    }
}

#[test]
fn test_agent_throws_for_docker_without_name() {
    let options = AgentOptions {
        tool: "claude".to_string(),
        working_directory: "/tmp/test".to_string(),
        isolation: "docker".to_string(),
        docker: agent_commander::DockerOptions {
            image: Some("example/tool:1".into()),
            ..Default::default()
        },
        ..Default::default()
    };
    let result = agent(options);
    assert!(result.is_err());
    if let Err(e) = result {
        assert!(e.contains("container_name is required"));
    }
}

#[test]
fn test_agent_creates_with_valid_options() {
    let options = AgentOptions {
        tool: "claude".to_string(),
        working_directory: "/tmp/test".to_string(),
        isolation: "none".to_string(),
        ..Default::default()
    };
    let result = agent(options);
    assert!(result.is_ok());
}

#[test]
fn test_agent_creates_with_screen_isolation() {
    let options = AgentOptions {
        tool: "claude".to_string(),
        working_directory: "/tmp/test".to_string(),
        isolation: "screen".to_string(),
        screen_name: Some("test-screen".to_string()),
        ..Default::default()
    };
    let result = agent(options);
    assert!(result.is_ok());
}

#[test]
fn test_agent_creates_with_docker_isolation() {
    let options = AgentOptions {
        tool: "claude".to_string(),
        working_directory: "/tmp/test".to_string(),
        isolation: "docker".to_string(),
        docker: agent_commander::DockerOptions {
            image: Some("example/tool:1".into()),
            ..Default::default()
        },
        container_name: Some("test-container".to_string()),
        ..Default::default()
    };
    let result = agent(options);
    assert!(result.is_ok());
}

#[test]
fn test_agent_creates_with_all_options() {
    let options = AgentOptions {
        tool: "claude".to_string(),
        working_directory: "/tmp/test".to_string(),
        isolation: "none".to_string(),
        prompt: Some("Hello".to_string()),
        system_prompt: Some("You are helpful".to_string()),
        append_system_prompt: Some("Extra instructions".to_string()),
        model: Some("sonnet".to_string()),
        fallback_model: Some("haiku".to_string()),
        json: true,
        resume: Some("session-123".to_string()),
        verbose: true,
        replay_user_messages: true,
        session_id: Some("123e4567-e89b-12d3-a456-426614174000".to_string()),
        fork_session: true,
        ..Default::default()
    };
    let result = agent(options);
    assert!(result.is_ok());
}

#[test]
fn test_agent_creates_with_empty_isolation() {
    let options = AgentOptions {
        tool: "claude".to_string(),
        working_directory: "/tmp/test".to_string(),
        // isolation defaults to empty string
        ..Default::default()
    };
    let result = agent(options);
    assert!(result.is_ok());
}

#[test]
fn test_agent_options_default() {
    let options = AgentOptions::default();
    assert_eq!(options.tool, "");
    assert_eq!(options.working_directory, "");
    assert_eq!(options.isolation, "");
    assert!(!options.json);
    assert!(options.prompt.is_none());
    assert!(options.prompt_file.is_none());
    assert!(options.model.is_none());
    assert!(options.fallback_model.is_none());
    assert!(!options.verbose);
    assert!(!options.replay_user_messages);
    assert!(options.session_id.is_none());
    assert!(!options.fork_session);
}

#[tokio::test]
async fn test_agent_start_in_dry_run_mode() {
    let options = AgentOptions {
        tool: "echo".to_string(),
        working_directory: "/tmp/test".to_string(),
        prompt: Some("Hello".to_string()),
        isolation: "none".to_string(),
        ..Default::default()
    };
    let mut controller = agent(options).unwrap();

    let result = controller
        .start(AgentStartOptions {
            dry_run: true,
            ..Default::default()
        })
        .await;

    assert!(result.is_ok());
}

#[tokio::test]
async fn test_agent_stop_throws_for_no_isolation_without_start() {
    let options = AgentOptions {
        tool: "claude".to_string(),
        working_directory: "/tmp/test".to_string(),
        isolation: "none".to_string(),
        ..Default::default()
    };
    let mut controller = agent(options).unwrap();

    let result = controller.stop(AgentStopOptions::default()).await;

    assert!(result.is_err());
    assert!(result.unwrap_err().contains("Agent not started"));
}

#[tokio::test]
async fn test_agent_stop_in_dry_run_mode_with_screen() {
    let options = AgentOptions {
        tool: "claude".to_string(),
        working_directory: "/tmp/test".to_string(),
        isolation: "screen".to_string(),
        screen_name: Some("test-session".to_string()),
        ..Default::default()
    };
    let mut controller = agent(options).unwrap();

    let result = controller
        .stop(AgentStopOptions {
            dry_run: true,
            ..Default::default()
        })
        .await
        .unwrap();

    assert_eq!(result.exit_code, Some(0));
    assert_eq!(result.plain_output, "");
    assert!(result.parsed_output.is_none());
}

#[tokio::test]
#[cfg(not(target_os = "windows"))]
async fn test_agent_start_and_stop_with_no_isolation() {
    let options = AgentOptions {
        tool: "echo".to_string(),
        working_directory: "/tmp".to_string(),
        prompt: Some("Hello World".to_string()),
        isolation: "none".to_string(),
        ..Default::default()
    };
    let mut controller = agent(options).unwrap();

    controller
        .start(AgentStartOptions {
            attached: false,
            ..Default::default()
        })
        .await
        .unwrap();
    let result = controller.stop(AgentStopOptions::default()).await.unwrap();

    assert_eq!(result.exit_code, Some(0));
    assert!(result.plain_output.contains("Hello World"));
}

#[tokio::test]
#[cfg(not(target_os = "windows"))]
async fn test_agent_stdin_tools_handle_large_shell_sensitive_prompts_through_file() {
    let temp_dir = std::env::temp_dir().join(format!(
        "agent-commander-test-bin-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&temp_dir).unwrap();
    for tool in ["agent", "qwen", "gemini"] {
        let fake_tool = temp_dir.join(tool);
        std::fs::write(
            &fake_tool,
            "#!/usr/bin/env bash\nwc -c | tr -d \"[:space:]\"\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = std::fs::metadata(&fake_tool).unwrap().permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&fake_tool, permissions).unwrap();
        }
    }

    let _path_lock = PATH_LOCK.lock().await;
    let previous_path = std::env::var("PATH").unwrap_or_default();
    std::env::set_var("PATH", format!("{}:{}", temp_dir.display(), previous_path));
    let _path_guard = PathGuard {
        previous_path,
        temp_dir,
    };

    for tool in ["agent", "qwen", "gemini"] {
        let prompt = format!("{}\n' \"$HOME\" `pwd`", "x".repeat(3 * 1024 * 1024));
        let system_prompt = "system instructions".to_string();
        let expected_bytes = format!("{}\n\n{}", system_prompt, prompt).len();
        let options = AgentOptions {
            tool: tool.to_string(),
            working_directory: "/tmp".to_string(),
            prompt: Some(prompt),
            system_prompt: Some(system_prompt),
            isolation: "none".to_string(),
            ..Default::default()
        };
        let mut controller = agent(options).unwrap();

        controller
            .start(AgentStartOptions {
                attached: false,
                ..Default::default()
            })
            .await
            .unwrap();
        let result = controller.stop(AgentStopOptions::default()).await.unwrap();

        assert_eq!(result.exit_code, Some(0), "tool: {}", tool);
        assert_eq!(
            result.plain_output.trim(),
            expected_bytes.to_string(),
            "tool: {}",
            tool
        );
    }
}

#[tokio::test]
#[cfg(not(target_os = "windows"))]
async fn test_agent_stop_includes_normalized_metadata_for_claude_json_result_output() {
    let temp_dir = std::env::temp_dir().join(format!(
        "agent-commander-test-bin-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&temp_dir).unwrap();
    let fake_claude = temp_dir.join("claude");
    std::fs::write(
        &fake_claude,
        r#"#!/usr/bin/env bash
printf '%s\n' '{"type":"system","session_id":"claude-session-1"}'
printf '%s\n' '{"type":"assistant","message":{"usage":{"input_tokens":100,"output_tokens":25,"cache_creation_input_tokens":5,"cache_read_input_tokens":7}}}'
printf '%s\n' '{"type":"result","subtype":"success","session_id":"claude-session-1","total_cost_usd":0.0123,"result":"Implemented the requested change."}'
"#,
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(&fake_claude).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&fake_claude, permissions).unwrap();
    }

    let _path_lock = PATH_LOCK.lock().await;
    let previous_path = std::env::var("PATH").unwrap_or_default();
    std::env::set_var("PATH", format!("{}:{}", temp_dir.display(), previous_path));
    let _path_guard = PathGuard {
        previous_path,
        temp_dir,
    };

    let options = AgentOptions {
        tool: "claude".to_string(),
        working_directory: "/tmp".to_string(),
        prompt: Some("hello".to_string()),
        isolation: "none".to_string(),
        json: true,
        ..Default::default()
    };
    let mut controller = agent(options).unwrap();

    controller
        .start(AgentStartOptions {
            attached: false,
            ..Default::default()
        })
        .await
        .unwrap();
    let result = controller.stop(AgentStopOptions::default()).await.unwrap();

    assert_eq!(result.exit_code, Some(0));
    assert_eq!(result.session_id, Some("claude-session-1".to_string()));
    assert_eq!(result.metadata.tool, "claude");
    assert!(result.metadata.success);
    assert_eq!(
        result.metadata.session_id,
        Some("claude-session-1".to_string())
    );
    assert_eq!(result.metadata.anthropic_total_cost_usd, Some(0.0123));
    assert_eq!(
        result.metadata.result_summary,
        Some("Implemented the requested change.".to_string())
    );
    assert!(!result.metadata.error_during_execution);

    let usage = result.metadata.stream_token_usage.as_ref().unwrap();
    assert_eq!(
        usage.get("inputTokens").and_then(serde_json::Value::as_u64),
        Some(100)
    );
    assert_eq!(
        usage
            .get("outputTokens")
            .and_then(serde_json::Value::as_u64),
        Some(25)
    );
    assert_eq!(
        usage
            .get("cacheCreationTokens")
            .and_then(serde_json::Value::as_u64),
        Some(5)
    );
    assert_eq!(
        usage
            .get("cacheReadTokens")
            .and_then(serde_json::Value::as_u64),
        Some(7)
    );
}
