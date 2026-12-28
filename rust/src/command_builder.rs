//! Build command strings for different agent tools

use crate::tools::shell::escape_arg;
// The same quoting rules command-stream audits for `bash -c` strings.
use crate::tool_overrides::ToolOverrides;
use crate::tools::launch_options::{
    check_launch_options_against, launch_capabilities, LaunchOptions,
};
use crate::tools::{
    agent::{self, AgentBuildOptions},
    claude::{self, ClaudeBuildOptions},
    codex::{self, CodexBuildOptions},
    gemini::{self, GeminiBuildOptions},
    opencode::{self, OpencodeBuildOptions},
    qwen::{self, QwenBuildOptions},
};
use command_stream::quote::{escape_for_double_quotes, escape_for_single_quotes};

/// Agent command build options
#[derive(Debug, Clone, Default)]
pub struct AgentCommandOptions {
    pub tool: String,
    pub working_directory: String,
    pub prompt: Option<String>,
    pub prompt_file: Option<String>,
    pub system_prompt: Option<String>,
    pub append_system_prompt: Option<String>,
    pub model: Option<String>,
    pub fallback_model: Option<String>,
    pub json: bool,
    pub verbose: bool,
    pub replay_user_messages: bool,
    pub resume: Option<String>,
    pub session_id: Option<String>,
    pub fork_session: bool,
    pub read_only: bool,
    /// Codex sandbox policy.
    pub sandbox: Option<String>,
    /// Codex approval policy.
    pub approval_mode: Option<String>,
    pub plan_only: bool,
    /// Approve each mutating command (`--permission-mode ask` / `--approve-each`)
    pub approve_each: bool,
    /// Prompt and follow-ups arrive as stream-json stdin frames (live input;
    /// claude, qwen, agent and compatible Antigravity versions)
    pub stream_input: bool,
    pub executable: Option<String>,
    pub extra_args: Vec<String>,
    pub extra_env: Vec<(String, String)>,
    /// Variables removed from the inherited environment (`env -u`)
    pub unset_env: Vec<String>,
    pub skip_default_safety_flags: bool,
    pub isolation: String,
    pub screen_name: Option<String>,
    pub container_name: Option<String>,
    pub detached: bool,
    /// Docker image and run flags.
    pub docker: crate::DockerOptions,
    /// Allocate a container TTY when stdout is a terminal.
    pub docker_tty: bool,
    /// Host file Docker writes the created container ID into.
    pub docker_cid_file: Option<String>,
    /// Additional environment variable names to forward to Docker.
    pub docker_env: Vec<String>,
    /// Shared launch options (reasoning effort, MCP servers, extra directories)
    pub launch: LaunchOptions,
    /// Caller replacements for the command builder or capability flags
    pub overrides: ToolOverrides,
}

/// Check whether a tool has an enforceable native read-only/planning mode.
pub fn supports_read_only(tool: &str) -> bool {
    matches!(
        tool,
        "claude" | "codex" | "opencode" | "gemini" | "qwen" | "agent"
    )
}

/// Build the standard error for tools without enforceable read-only mode.
pub fn read_only_unsupported_error(tool: &str) -> String {
    format!(
        "Tool \"{}\" does not support enforceable read-only mode. Choose one of: claude, codex, opencode, gemini, qwen, agent; or run without --read-only.",
        tool
    )
}

/// Build the base tool command (generic)
fn build_tool_command(tool: &str, prompt: Option<&str>, system_prompt: Option<&str>) -> String {
    let mut command = tool.to_string();

    if let Some(p) = prompt.filter(|p| !p.is_empty()) {
        command.push_str(&format!(" --prompt {}", escape_arg(p)));
    }

    if let Some(sp) = system_prompt.filter(|sp| !sp.is_empty()) {
        command.push_str(&format!(" --system-prompt {}", escape_arg(sp)));
    }

    command
}

/// Build screen isolation command
fn build_screen_command(base_command: &str, screen_name: Option<&str>, detached: bool) -> String {
    let session_name = screen_name.map(|s| s.to_string()).unwrap_or_else(|| {
        format!(
            "agent-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis()
        )
    });

    if detached {
        // Start detached screen session
        format!(
            "screen -dmS \"{}\" bash -c '{}'",
            session_name,
            escape_for_single_quotes(base_command)
        )
    } else {
        // Start attached screen session
        format!(
            "screen -S \"{}\" bash -c '{}'",
            session_name,
            escape_for_single_quotes(base_command)
        )
    }
}

/// Names forwarded into a docker container: `extra_env` plus the gateway
/// token variable. Invalid names panic, as in `build_command_head`.
fn docker_env_names(options: &AgentCommandOptions) -> Vec<String> {
    let mut names = options.docker_env.clone();
    for (name, _) in &options.extra_env {
        assert!(
            crate::tools::shell::is_valid_env_name(name),
            "invalid environment variable name: {name}"
        );
        if !names.contains(name) {
            names.push(name.clone());
        }
    }
    if let Some(gateway) = &options.launch.gateway {
        if !names.contains(&gateway.token_env) {
            names.push(gateway.token_env.clone());
        }
    }
    if let Some(variable) = crate::openai_compatible_gateway::config_variable(
        &options.tool,
        options.launch.gateway.as_ref(),
    ) {
        if !names.iter().any(|name| name == variable) {
            names.push(variable.to_owned());
        }
    }
    if options.launch.web_environment_prepared {
        for &name in crate::web_access::env_names(&options.tool) {
            if !names.iter().any(|value| value == name) {
                names.push(name.into());
            }
        }
    }
    names
}

/// Build the command for executing an agent
///
/// # Arguments
/// * `options` - Command options
///
/// # Returns
/// The command string
pub fn build_agent_command(options: &AgentCommandOptions) -> String {
    let mut docker_options;
    let options = if options.isolation == "docker" {
        docker_options = options.clone();
        docker_options.working_directory = std::path::absolute(&options.working_directory)
            .expect("Docker working directory")
            .to_string_lossy()
            .into_owned();
        &docker_options
    } else {
        options
    };
    // A planning request implies a read-only restriction for tools that do not
    // distinguish the two modes.
    let read_only_requested = options.read_only || options.plan_only;

    assert!(
        !read_only_requested
            || supports_read_only(&options.tool)
            || (options.plan_only && matches!(options.tool.as_str(), "agy" | "antigravity")),
        "{}",
        read_only_unsupported_error(&options.tool)
    );

    // Per-command approval ("ask" mode) is only enforceable on tools that expose
    // a drivable JSON permission request/response protocol (agent, claude). Fail
    // clearly for the rest, mirroring the --read-only gate above.
    assert!(
        !(options.approve_each && !crate::permissions::supports_ask(&options.tool)),
        "{}",
        crate::permissions::ask_unsupported_error(&options.tool)
    );

    let capabilities = options
        .overrides
        .launch_capabilities
        .unwrap_or_else(|| launch_capabilities(&options.tool));
    if let Err(error) = check_launch_options_against(&options.tool, &options.launch, &capabilities)
    {
        panic!("{error}");
    }
    assert!(
        options.launch.input_files.is_empty(),
        "Use Agent::start to stage input_files"
    );

    // A caller's builder replaces the tool-specific one (issue #57).
    let base_command = match &options.overrides.build_command {
        Some(build) => build(options),
        None => build_base_command(options),
    };

    // Wrap in bash -c with working directory change
    let mut full_command = format!(
        "bash -c \"cd {} && {}\"",
        escape_for_double_quotes(&escape_arg(&options.working_directory)),
        escape_for_double_quotes(&base_command)
    );

    // Apply isolation wrapper
    match options.isolation.as_str() {
        "screen" => {
            full_command = build_screen_command(
                &full_command,
                options.screen_name.as_deref(),
                options.detached,
            );
        }
        "docker" => {
            full_command =
                crate::docker::build_command(&full_command, options, &docker_env_names(options));
        }
        _ => {}
    }

    full_command
}

/// Build the native tool command without the working-directory and isolation
/// wrappers. A `ToolOverrides::build_command` can call it and extend the result.
pub fn build_base_command(options: &AgentCommandOptions) -> String {
    // A planning request implies a read-only restriction for tools that do not
    // distinguish the two modes.
    let read_only_requested = options.read_only || options.plan_only;
    let launch = || {
        crate::notation::native_launch(&options.launch, &options.working_directory)
            .unwrap_or_else(|e| panic!("{e}"))
    };
    let gateway_model = || {
        crate::openai_compatible_gateway::model(
            &options.tool,
            options.launch.gateway.as_ref(),
            options.model.as_deref(),
        )
        .unwrap_or_else(|error| panic!("{error}"))
    };
    match options.tool.as_str() {
        "claude" => {
            let launch = launch();
            if let Some(file) = &launch.json_schema_file {
                let path = std::path::Path::new(&options.working_directory).join(file);
                if path.try_exists().unwrap_or(true) {
                    crate::claude_schema::check_file(&path)
                        .unwrap_or_else(|error| panic!("{error}"));
                }
            }
            claude::build_command(&ClaudeBuildOptions {
                prompt: options.prompt.clone(),
                prompt_file: options.prompt_file.clone(),
                system_prompt: options.system_prompt.clone(),
                append_system_prompt: options.append_system_prompt.clone(),
                model: options.model.clone(),
                fallback_model: options.fallback_model.clone(),
                json: options.json,
                json_input: options.stream_input,
                verbose: options.verbose,
                replay_user_messages: options.replay_user_messages,
                resume: options.resume.clone(),
                session_id: options.session_id.clone(),
                fork_session: options.fork_session,
                print: false,
                read_only: read_only_requested,
                approve_each: options.approve_each,
                executable: options.executable.clone(),
                extra_env: options.extra_env.clone(),
                unset_env: options.unset_env.clone(),
                extra_args: options.extra_args.clone(),
                skip_default_safety_flags: options.skip_default_safety_flags,
                permission_mode: None,
                stream_input: options.stream_input,
                launch,
            })
        }
        "codex" => codex::build_command(&CodexBuildOptions {
            prompt: options.prompt.clone(),
            prompt_file: options.prompt_file.clone(),
            system_prompt: options.system_prompt.clone(),
            model: options.model.clone(),
            json: options.json,
            resume: options.resume.clone(),
            read_only: read_only_requested,
            executable: options.executable.clone(),
            extra_env: options.extra_env.clone(),
            unset_env: options.unset_env.clone(),
            extra_args: options.extra_args.clone(),
            skip_default_safety_flags: options.skip_default_safety_flags,
            sandbox_mode: options.sandbox.clone(),
            approval_mode: options.approval_mode.clone(),
            launch: launch(),
        }),
        "opencode" => opencode::build_command(&OpencodeBuildOptions {
            prompt: options.prompt.clone(),
            prompt_file: options.prompt_file.clone(),
            system_prompt: options.system_prompt.clone(),
            model: gateway_model(),
            json: options.json,
            resume: options.resume.clone(),
            read_only: read_only_requested,
            executable: options.executable.clone(),
            extra_env: options.extra_env.clone(),
            unset_env: options.unset_env.clone(),
            extra_args: options.extra_args.clone(),
            launch: options.launch.clone(),
        }),
        "agent" => agent::build_command(&AgentBuildOptions {
            resume: options.resume.clone(),
            prompt: options.prompt.clone(),
            prompt_file: options.prompt_file.clone(),
            system_prompt: options.system_prompt.clone(),
            model: gateway_model(),
            temperature: options.launch.temperature,
            compact_json: false,
            use_existing_claude_oauth: false,
            read_only: read_only_requested,
            plan_only: options.plan_only,
            approve_each: options.approve_each,
            permission_mode: None,
            permission: None,
            web_access: options.launch.web_access,
            web_environment_prepared: options.launch.web_environment_prepared,
            stream_input: options.stream_input,
            json_input: options.stream_input,
            executable: options.executable.clone(),
            extra_env: options.extra_env.clone(),
            unset_env: options.unset_env.clone(),
            extra_args: options.extra_args.clone(),
        }),
        "gemini" => {
            let options = GeminiBuildOptions {
                sandbox: options.sandbox.as_deref() == Some("true"),
                resume: options.resume.clone(),
                prompt: options.prompt.clone(),
                prompt_file: options.prompt_file.clone(),
                system_prompt: options.system_prompt.clone(),
                model: options.model.clone(),
                json: options.json,
                read_only: read_only_requested,
                executable: options.executable.clone(),
                extra_env: options.extra_env.clone(),
                unset_env: options.unset_env.clone(),
                extra_args: options.extra_args.clone(),
                skip_default_safety_flags: options.skip_default_safety_flags,
                launch: options.launch.clone(),
                ..GeminiBuildOptions::new()
            };
            gemini::build_command(&options)
        }
        "pi" => crate::tools::pi::build_command(options),
        "agy" | "antigravity" => crate::tools::agy::build_command(options),
        "qwen" => {
            let options = QwenBuildOptions {
                prompt: options.prompt.clone(),
                prompt_file: options.prompt_file.clone(),
                system_prompt: options.system_prompt.clone(),
                model: options.model.clone(),
                json: options.json,
                resume: options.resume.clone(),
                read_only: read_only_requested,
                executable: options.executable.clone(),
                extra_env: options.extra_env.clone(),
                unset_env: options.unset_env.clone(),
                extra_args: options.extra_args.clone(),
                skip_default_safety_flags: options.skip_default_safety_flags,
                launch: launch(),
                json_input: options.stream_input,
                stream_input: options.stream_input,
                ..QwenBuildOptions::new()
            };
            qwen::build_command(&options)
        }
        // Unknown tool, use generic command builder
        _ => build_tool_command(
            &options.tool,
            options.prompt.as_deref(),
            options.system_prompt.as_deref(),
        ),
    }
}

/// Build stop command for screen sessions
///
/// # Arguments
/// * `screen_name` - Screen session name
///
/// # Returns
/// Stop command
pub fn build_screen_stop_command(screen_name: &str) -> String {
    format!("screen -S \"{}\" -X quit", screen_name)
}

/// Build stop command for docker containers
///
/// # Arguments
/// * `container_name` - Container name
///
/// # Returns
/// Stop command
pub fn build_docker_stop_command(container_name: &str) -> String {
    format!("docker stop -- {}", escape_arg(container_name))
}

/// Build stdin piping command for tools that accept input via stdin
///
/// # Arguments
/// * `input` - Input to pipe
/// * `command` - Command to pipe to
///
/// # Returns
/// Piped command
pub fn build_piped_command(input: &str, command: &str) -> String {
    let escaped_input = escape_for_single_quotes(input);
    format!("printf '%s' '{}' | {}", escaped_input, command)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_agent_command_basic_claude() {
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt: Some("Hello".to_string()),
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("bash -c"));
        assert!(command.contains("cd"));
        assert!(command.contains("/tmp/test"));
        assert!(command.contains("claude"));
        assert!(command.contains("-p"));
        assert!(command.contains("Hello"));
    }

    #[test]
    fn test_build_agent_command_with_system_prompt() {
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt: Some("Hello".to_string()),
            system_prompt: Some("You are helpful".to_string()),
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("-p"));
        assert!(command.contains("--system-prompt"));
        assert!(command.contains("You are helpful"));
    }

    #[test]
    fn test_build_agent_command_claude_with_fallback_model() {
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            model: Some("opus".to_string()),
            fallback_model: Some("sonnet".to_string()),
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("--model"));
        assert!(command.contains("--model opus"));
        assert!(command.contains("--fallback-model"));
        assert!(command.contains("--fallback-model sonnet"));
    }

    #[test]
    fn test_build_agent_command_claude_with_append_system_prompt() {
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            append_system_prompt: Some("Extra instructions".to_string()),
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("--append-system-prompt"));
        assert!(command.contains("Extra instructions"));
    }

    #[test]
    fn test_build_agent_command_claude_with_session_management() {
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            resume: Some("abc123".to_string()),
            session_id: Some("123e4567-e89b-12d3-a456-426614174000".to_string()),
            fork_session: true,
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("--resume"));
        assert!(command.contains("abc123"));
        assert!(command.contains("--session-id"));
        assert!(command.contains("123e4567-e89b-12d3-a456-426614174000"));
        assert!(command.contains("--fork-session"));
    }

    #[test]
    fn test_build_agent_command_claude_with_verbose_streaming() {
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            verbose: true,
            replay_user_messages: true,
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("--verbose"));
        assert!(command.contains("--replay-user-messages"));
    }

    #[test]
    fn test_build_agent_command_claude_raw_passthrough() {
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt: Some("Hello".to_string()),
            executable: Some("/opt/Claude Code/bin/claude".to_string()),
            extra_env: vec![
                (
                    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".to_string(),
                    "1".to_string(),
                ),
                ("MCP_TIMEOUT".to_string(), "10000".to_string()),
            ],
            extra_args: vec![
                "--mcp-config".to_string(),
                "/tmp/mcp config.json".to_string(),
                "--permission-mode".to_string(),
                "default".to_string(),
            ],
            skip_default_safety_flags: true,
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        // Environment values travel through spawn, not argv (issue #60).
        assert!(!command.contains("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"));
        assert!(!command.contains("MCP_TIMEOUT"));
        assert!(command.contains("/opt/Claude Code/bin/claude"));
        assert!(command.contains("--mcp-config"));
        assert!(command.contains("/tmp/mcp config.json"));
        assert!(command.contains("--permission-mode"));
        assert!(command.contains("default"));
        assert!(!command.contains("--dangerously-skip-permissions"));
    }

    #[test]
    fn test_docker_forwards_extra_env_by_name_only() {
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt: Some("Hello".to_string()),
            extra_env: vec![("API_TOKEN".to_string(), "sk-secret".to_string())],
            isolation: "docker".to_string(),
            docker: crate::DockerOptions {
                image: Some("example/tool:1".into()),
                ..Default::default()
            },
            container_name: Some("c".to_string()),
            ..Default::default()
        };
        let command = build_agent_command(&options);
        assert!(command.contains(" -e API_TOKEN "));
        assert!(!command.contains("sk-secret"));
    }

    #[test]
    fn test_claude_prompt_and_schema_files_replace_inline_values() {
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt: Some("Hello".to_string()),
            system_prompt: Some("PRIVATE-SYSTEM".to_string()),
            append_system_prompt: Some("PRIVATE-APPEND".to_string()),
            launch: crate::tools::launch_options::LaunchOptions {
                json_schema: Some(r#"{"type":"object","secretField":1}"#.to_string()),
                json_schema_file: Some("/tmp/d/schema.json".to_string()),
                system_prompt_file: Some("/tmp/d/system-prompt.txt".to_string()),
                append_system_prompt_file: Some("/tmp/d/append.txt".to_string()),
                ..Default::default()
            },
            ..Default::default()
        };
        let command = build_agent_command(&options);
        assert!(!command.contains("PRIVATE"));
        assert!(!command.contains("secretField"));
        assert!(command.contains("--system-prompt-file /tmp/d/system-prompt.txt"));
        assert!(command.contains("--append-system-prompt-file /tmp/d/append.txt"));
        assert!(
            command.contains("--json-schema \\\"\\$(cat /tmp/d/schema.json)\\\""),
            "{command}"
        );
    }

    #[test]
    fn test_build_agent_command_qwen_raw_passthrough() {
        let options = AgentCommandOptions {
            tool: "qwen".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt_file: Some("/tmp/prompt.txt".to_string()),
            executable: Some("/opt/qwen code/qwen".to_string()),
            extra_env: vec![("QWEN_HOME".to_string(), "/tmp/qwen home".to_string())],
            extra_args: vec![
                "--checkpointing".to_string(),
                "--approval-mode".to_string(),
                "default".to_string(),
            ],
            skip_default_safety_flags: true,
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("cat"));
        assert!(command.contains("/tmp/prompt.txt"));
        assert!(!command.contains("QWEN_HOME"));
        assert!(command.contains("/opt/qwen code/qwen"));
        assert!(command.contains("--checkpointing"));
        assert!(command.contains("--approval-mode"));
        assert!(command.contains("default"));
        assert!(!command.contains("--yolo"));
    }

    #[test]
    fn test_build_agent_command_gemini_raw_passthrough() {
        let options = AgentCommandOptions {
            tool: "gemini".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt_file: Some("/tmp/prompt.txt".to_string()),
            executable: Some("/opt/gemini cli/gemini".to_string()),
            extra_env: vec![("GEMINI_HOME".to_string(), "/tmp/gemini home".to_string())],
            extra_args: vec!["--telemetry".to_string(), "false".to_string()],
            skip_default_safety_flags: true,
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("cat"));
        assert!(command.contains("/tmp/prompt.txt"));
        assert!(!command.contains("GEMINI_HOME"));
        assert!(command.contains("/opt/gemini cli/gemini"));
        assert!(command.contains("--telemetry"));
        assert!(command.contains("false"));
        assert!(!command.contains("--yolo"));
    }

    #[test]
    fn test_build_agent_command_unknown_tool() {
        let options = AgentCommandOptions {
            tool: "unknown-tool".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt: Some("Hello".to_string()),
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("bash -c"));
        assert!(command.contains("unknown-tool"));
        assert!(command.contains("--prompt"));
    }

    #[test]
    fn test_build_agent_command_screen_isolation() {
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            isolation: "screen".to_string(),
            screen_name: Some("my-session".to_string()),
            detached: true,
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("screen"));
        assert!(command.contains("-dmS"));
        assert!(command.contains("my-session"));
    }

    #[test]
    fn test_build_agent_command_docker_isolation() {
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            isolation: "docker".to_string(),
            docker: crate::DockerOptions {
                image: Some("example/tool:1".into()),
                ..Default::default()
            },
            container_name: Some("my-container".to_string()),
            detached: true,
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("docker run"));
        assert!(command.contains("-d"));
        assert!(command.contains("--name my-container"));
        let mount_path = std::path::absolute(&options.working_directory).unwrap();
        let path = mount_path.display();
        assert!(command.contains(&format!("-v {}", escape_arg(&format!("{path}:{path}")))));
    }

    #[test]
    fn test_build_agent_command_with_model() {
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            model: Some("opus".to_string()),
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("--model"));
        assert!(command.contains("--model opus"));
    }

    #[test]
    fn test_build_agent_command_codex() {
        let options = AgentCommandOptions {
            tool: "codex".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt: Some("Hello".to_string()),
            json: true,
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("codex"));
        assert!(command.contains("exec"));
        assert!(command.contains("--json"));
    }

    #[test]
    fn test_build_agent_command_codex_prompt_file() {
        let inline_prompt = "Secret prompt with 'quotes', $HOME, and `pwd`";
        let options = AgentCommandOptions {
            tool: "codex".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt: Some(inline_prompt.to_string()),
            system_prompt: Some("System instructions".to_string()),
            prompt_file: Some("/tmp/agent prompt.txt".to_string()),
            json: true,
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("cat"));
        assert!(command.contains("/tmp/agent prompt.txt"));
        assert!(command.contains("codex"));
        assert!(!command.contains(inline_prompt));
        assert!(!command.contains("System instructions"));
    }

    #[test]
    fn test_build_agent_command_claude_prompt_file() {
        let inline_prompt = "Secret prompt with 'quotes', $HOME, and `pwd`";
        let options = AgentCommandOptions {
            tool: "claude".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt: Some(inline_prompt.to_string()),
            system_prompt: Some("You are helpful".to_string()),
            prompt_file: Some("/tmp/agent prompt.txt".to_string()),
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("cat"));
        assert!(command.contains("/tmp/agent prompt.txt"));
        assert!(command.contains("claude"));
        assert!(command.contains("--system-prompt"));
        assert!(command.contains("You are helpful"));
        assert!(!command.contains(inline_prompt));
    }

    #[test]
    fn test_build_agent_command_qwen_prompt_file() {
        let inline_prompt = "Secret prompt with 'quotes', $HOME, and `pwd`";
        let options = AgentCommandOptions {
            tool: "qwen".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt: Some(inline_prompt.to_string()),
            system_prompt: Some("System instructions".to_string()),
            prompt_file: Some("/tmp/agent prompt.txt".to_string()),
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("cat"));
        assert!(command.contains("/tmp/agent prompt.txt"));
        assert!(command.contains("qwen"));
        assert!(!command.contains(inline_prompt));
        assert!(!command.contains("System instructions"));
    }

    #[test]
    fn test_build_agent_command_gemini_prompt_file() {
        let inline_prompt = "Secret prompt with 'quotes', $HOME, and `pwd`";
        let options = AgentCommandOptions {
            tool: "gemini".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt: Some(inline_prompt.to_string()),
            system_prompt: Some("System instructions".to_string()),
            prompt_file: Some("/tmp/agent prompt.txt".to_string()),
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("cat"));
        assert!(command.contains("/tmp/agent prompt.txt"));
        assert!(command.contains("gemini"));
        assert!(!command.contains(inline_prompt));
        assert!(!command.contains("System instructions"));
    }

    #[test]
    fn test_build_agent_command_opencode() {
        let options = AgentCommandOptions {
            tool: "opencode".to_string(),
            working_directory: "/tmp/test".to_string(),
            prompt: Some("Hello".to_string()),
            json: true,
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("opencode"));
        assert!(command.contains("run"));
        assert!(command.contains("--format"));
    }

    #[test]
    fn test_build_agent_command_agent_tool() {
        let options = AgentCommandOptions {
            tool: "agent".to_string(),
            working_directory: "/tmp/test".to_string(),
            model: Some("grok".to_string()),
            isolation: "none".to_string(),
            ..Default::default()
        };

        let command = build_agent_command(&options);
        assert!(command.contains("agent"));
        assert!(command.contains("--model"));
        assert!(command.contains("opencode/grok-code"));
    }

    #[test]
    fn test_build_screen_stop_command() {
        let command = build_screen_stop_command("my-session");
        assert!(command.contains("screen"));
        assert!(command.contains("-S \"my-session\""));
        assert!(command.contains("-X quit"));
    }

    #[test]
    fn test_build_docker_stop_command() {
        let command = build_docker_stop_command("my-container");
        assert_eq!(command, "docker stop -- my-container");
    }

    #[test]
    fn test_build_piped_command_basic() {
        let command = build_piped_command("Hello World", "mycommand --flag");
        assert!(command.contains("printf '%s'"));
        assert!(command.contains("Hello World"));
        assert!(command.contains("mycommand --flag"));
    }

    #[test]
    fn test_build_piped_command_escapes_quotes() {
        let command = build_piped_command("It's working", "mycommand");
        assert!(command.contains("'\\''"));
    }
}
