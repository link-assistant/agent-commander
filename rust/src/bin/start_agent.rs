//! start-agent CLI command
//! Start an agent with specified configuration

#[path = "start_agent/run_result.rs"]
mod run_result;

use agent_commander::{
    agent, parse_start_agent_args, show_start_agent_help, validate_start_agent_options,
    AgentOptions, AgentStartOptions, LaunchOptions,
};

fn parse_tool_env(entries: Vec<String>) -> Result<Vec<(String, String)>, String> {
    entries
        .into_iter()
        .map(|entry| {
            entry
                .split_once('=')
                .map(|(key, value)| (key.to_string(), value.to_string()))
                .ok_or_else(|| format!("Invalid --tool-env value \"{}\". Use KEY=VALUE.", entry))
        })
        .collect()
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(code) = agent_commander::connectors::run_connector_cli(&args) {
        std::process::exit(code);
    }
    let options = parse_start_agent_args(&args);

    // Show help if requested
    if options.help {
        show_start_agent_help();
        std::process::exit(0);
    }

    // Validate options
    let validation = validate_start_agent_options(&options);
    if !validation.valid {
        eprintln!("Error: Invalid options\n");
        for error in &validation.errors {
            eprintln!("  - {}", error);
        }
        eprintln!("\nRun \"start-agent --help\" for usage information.");
        std::process::exit(1);
    }

    let extra_env = match parse_tool_env(options.tool_env) {
        Ok(extra_env) => extra_env,
        Err(error) => {
            eprintln!("Error: {}", error);
            std::process::exit(1);
        }
    };

    // Create agent controller
    let agent_options = AgentOptions {
        tool: options.tool.unwrap_or_default(),
        working_directory: options.working_directory.unwrap_or_default(),
        prompt: options.prompt,
        prompt_file: options.prompt_file,
        system_prompt: options.system_prompt,
        append_system_prompt: options.append_system_prompt,
        model: options.model,
        fallback_model: options.fallback_model,
        resume: options.resume,
        verbose: options.verbose,
        replay_user_messages: options.replay_user_messages,
        session_id: options.session_id,
        fork_session: options.fork_session,
        json: options.json,
        read_only: options.read_only,
        plan_only: options.plan_only,
        approve_each: options.approve_each,
        executable: options.tool_executable,
        extra_args: options.tool_args,
        extra_env,
        skip_default_safety_flags: options.skip_default_safety_flags,
        isolation: options.isolation,
        screen_name: options.screen_name,
        container_name: options.container_name,
        docker: options.docker,
        launch: LaunchOptions {
            reasoning_effort: options.reasoning_effort,
            max_output_tokens: options.max_output_tokens,
            temperature: options.temperature,
            mcp_config: options.mcp_config,
            strict_mcp_config: options.strict_mcp_config,
            additional_directories: options.additional_directories,
            attachments: options.attachments,
            input_files: options.input_files,
            web_access: options.web_access,
            json_schema: options.json_schema,
            gateway: options.gateway,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut controller = match agent(agent_options) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Error: {}", e);
            std::process::exit(1);
        }
    };

    // Start the agent
    let start_options = AgentStartOptions {
        dry_run: options.dry_run,
        detached: options.detached,
        attached: options.attached && !options.result_json,
        timeout: options.timeout,
        close_timeout: options.close_timeout,
    };

    if let Err(e) = controller.start(start_options).await {
        eprintln!("Error: {}", e);
        std::process::exit(1);
    }

    // If not detached, wait for completion
    if !options.detached && !options.dry_run {
        match controller.stop(Default::default()).await {
            Ok(result) => {
                if options.result_json {
                    let response = run_result::response(&result);
                    println!("{response}");
                    if response["success"] == false {
                        std::process::exit(result.exit_code.unwrap_or(124).max(1));
                    }
                }
                if result.error_type.as_deref() == Some("timeout") {
                    eprintln!("The agent exceeded its run deadline.");
                }
                if result.metadata.terminated_after_result && result.metadata.success {
                    std::process::exit(0);
                }
                std::process::exit(result.exit_code.unwrap_or(124));
            }
            Err(e) => {
                eprintln!("Error: {}", e);
                std::process::exit(1);
            }
        }
    }
}
