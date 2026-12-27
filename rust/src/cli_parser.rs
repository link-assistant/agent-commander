//! Parse CLI arguments
//! Simple argument parser without external dependencies

use std::{collections::HashMap, time::Duration};

use crate::{isolation::validate_run_timeout, DockerOptions};

use crate::tools::launch_options::{
    normalize_gateway, validate_max_output_tokens, validate_temperature, GatewayOptions,
    MAX_OUTPUT_TOKENS_ERROR, TEMPERATURE_ERROR,
};

const VALUE_OPTION_KEYS: &[&str] = &["tool-arg", "docker-arg"];
const EQUALS_OPTION_KEYS: &[&str] = &[
    "max-output-tokens",
    "temperature",
    "timeout-ms",
    "close-timeout-ms",
    "docker-arg",
    "docker-image",
    "docker-network",
    "docker-memory",
    "docker-cpus",
    "input-file",
    "web-access",
];
/// Flags that never take a value, so they do not swallow the next argument.
const FLAG_OPTION_KEYS: &[&str] = &[
    "json",
    "result-json",
    "gateway-standalone-web-search",
    "docker-keep-container",
    "no-gateway-standalone-web-search",
];

/// Parsed command line arguments
#[derive(Debug, Clone, Default)]
pub struct ParsedArgs {
    pub options: HashMap<String, Vec<String>>,
    pub flags: Vec<String>,
    pub positional: Vec<String>,
}

impl ParsedArgs {
    /// Get an option value
    pub fn get(&self, key: &str) -> Option<&String> {
        self.options.get(key).and_then(|values| values.last())
    }

    /// Get all option values
    pub fn get_all(&self, key: &str) -> Vec<String> {
        self.options.get(key).cloned().unwrap_or_default()
    }

    /// Check if a flag is set
    pub fn has_flag(&self, key: &str) -> bool {
        self.flags.contains(&key.to_string()) || self.options.contains_key(key)
    }

    /// Get an option as boolean (flag presence)
    pub fn get_bool(&self, key: &str) -> bool {
        self.has_flag(key)
    }
}

/// Parse command line arguments
///
/// # Arguments
/// * `args` - Process arguments
///
/// # Returns
/// Parsed options
pub fn parse_args(args: &[String]) -> ParsedArgs {
    let mut parsed = ParsedArgs::default();
    let mut i = 0;

    while i < args.len() {
        let arg = &args[i];

        if arg.starts_with("--") {
            let key = arg.trim_start_matches("--");
            if matches!(key, "web-access" | "no-web-access") {
                parsed
                    .options
                    .entry("web-access".into())
                    .or_default()
                    .push((key == "web-access").to_string());
                i += 1;
                continue;
            }
            if let Some((name, value)) = key
                .split_once('=')
                .filter(|(name, _)| EQUALS_OPTION_KEYS.contains(name))
            {
                parsed
                    .options
                    .entry(name.to_string())
                    .or_default()
                    .push(value.to_string());
                i += 1;
                continue;
            }
            let key = key.to_string();
            let next_arg = args.get(i + 1);

            // Check if it's a flag (boolean) or has a value
            if let Some(next) = next_arg.filter(|_| !FLAG_OPTION_KEYS.contains(&key.as_str())) {
                if !next.starts_with("--") || VALUE_OPTION_KEYS.contains(&key.as_str()) {
                    parsed.options.entry(key).or_default().push(next.clone());
                    i += 1; // Skip next arg as it's the value
                } else {
                    parsed.flags.push(key);
                }
            } else {
                parsed.flags.push(key);
            }
        } else {
            parsed.positional.push(arg.clone());
        }

        i += 1;
    }

    parsed
}

/// Start agent options
#[derive(Debug, Clone, Default)]
pub struct StartAgentOptions {
    pub tool: Option<String>,
    pub working_directory: Option<String>,
    pub prompt: Option<String>,
    pub prompt_file: Option<String>,
    pub system_prompt: Option<String>,
    pub append_system_prompt: Option<String>,
    pub model: Option<String>,
    pub fallback_model: Option<String>,
    pub reasoning_effort: Option<String>,
    /// Native output token budget (`--max-output-tokens`).
    pub max_output_tokens: Option<u64>,
    /// Native sampling temperature (`--temperature`).
    pub temperature: Option<f64>,
    /// Parsing errors from numeric launch flags.
    pub generation_option_errors: Vec<String>,
    pub mcp_config: Option<String>,
    pub strict_mcp_config: bool,
    /// Extra directories the agent may access (`--add-dir`, repeatable)
    pub additional_directories: Vec<String>,
    /// Files attached to the prompt (`--attach`, repeatable)
    pub attachments: Vec<String>,
    /// Run input files (`--input-file`, repeatable).
    pub input_files: Vec<String>,
    /// Native web switch (`--web-access` or `--no-web-access`).
    pub web_access: Option<bool>,
    /// JSON Schema text for the final answer (`--json-schema`)
    pub json_schema: Option<String>,
    pub json: bool,
    /// Emit one final JSON response with tool activity.
    pub result_json: bool,
    /// API gateway (`--gateway-base-url` / `--gateway-router` plus
    /// `--gateway-token-env`)
    pub gateway: Option<GatewayOptions>,
    pub verbose: bool,
    pub replay_user_messages: bool,
    pub read_only: bool,
    pub plan_only: bool,
    /// Approve each command (ask mode); relayable only for: claude, agent
    pub approve_each: bool,
    pub resume: Option<String>,
    pub session_id: Option<String>,
    pub fork_session: bool,
    pub tool_executable: Option<String>,
    pub tool_args: Vec<String>,
    pub tool_env: Vec<String>,
    pub skip_default_safety_flags: bool,
    pub isolation: String,
    pub screen_name: Option<String>,
    pub container_name: Option<String>,
    /// Docker image and run flags.
    pub docker: DockerOptions,
    /// Overall deadline.
    pub timeout: Option<Duration>,
    /// Deadline termination grace and post-result close interval.
    pub close_timeout: Option<Duration>,
    pub dry_run: bool,
    pub detached: bool,
    pub attached: bool,
    pub help: bool,
}

/// Stop agent options
#[derive(Debug, Clone, Default)]
pub struct StopAgentOptions {
    pub isolation: Option<String>,
    pub screen_name: Option<String>,
    pub container_name: Option<String>,
    pub dry_run: bool,
    pub help: bool,
}

/// Parse start-agent CLI arguments
///
/// # Arguments
/// * `args` - Process arguments
///
/// # Returns
/// Parsed configuration
pub fn parse_start_agent_args(args: &[String]) -> StartAgentOptions {
    let parsed = parse_args(args);

    let detached = parsed.get_bool("detached");
    let isolation = parsed
        .get("isolation")
        .or_else(|| parsed.get("isolated"))
        .cloned()
        .unwrap_or_else(|| "none".to_string());

    let mut generation_option_errors = Vec::new();
    let max_output_tokens = parse_generation_option(
        &parsed,
        "max-output-tokens",
        MAX_OUTPUT_TOKENS_ERROR,
        &mut generation_option_errors,
    );
    let temperature = parse_generation_option(
        &parsed,
        "temperature",
        TEMPERATURE_ERROR,
        &mut generation_option_errors,
    );

    let mut parse_timeout = |key| {
        parse_generation_option::<u64>(
            &parsed,
            key,
            &format!("--{key} must be an integer number of milliseconds"),
            &mut generation_option_errors,
        )
        .map(Duration::from_millis)
    };
    let timeout = parse_timeout("timeout-ms");
    let close_timeout = parse_timeout("close-timeout-ms");
    let docker = DockerOptions {
        image: parsed.get("docker-image").cloned(),
        network: parse_docker_value(&parsed, "docker-network"),
        memory: parse_docker_value(&parsed, "docker-memory"),
        cpus: parse_docker_value(&parsed, "docker-cpus"),
        args: parsed.get_all("docker-arg"),
        keep_container: parsed.get_bool("docker-keep-container"),
    };
    if parsed.flags.iter().any(|flag| flag == "docker-arg") {
        generation_option_errors.push("--docker-arg must have a value".to_owned());
    }
    if parsed.flags.iter().any(|flag| flag == "input-file") {
        generation_option_errors.push("--input-file requires a path".into());
    }
    let web_access = parse_generation_option(
        &parsed,
        "web-access",
        "--web-access must be true or false",
        &mut generation_option_errors,
    );

    StartAgentOptions {
        tool: parsed.get("tool").cloned(),
        working_directory: parsed.get("working-directory").cloned(),
        prompt: parsed.get("prompt").cloned(),
        prompt_file: parsed.get("prompt-file").cloned(),
        system_prompt: parsed.get("system-prompt").cloned(),
        append_system_prompt: parsed.get("append-system-prompt").cloned(),
        model: parsed.get("model").cloned(),
        fallback_model: parsed.get("fallback-model").cloned(),
        reasoning_effort: parsed.get("reasoning-effort").cloned(),
        max_output_tokens,
        temperature,
        generation_option_errors,
        mcp_config: parsed.get("mcp-config").cloned(),
        strict_mcp_config: parsed.get_bool("strict-mcp-config"),
        additional_directories: parsed.get_all("add-dir"),
        attachments: parsed.get_all("attach"),
        input_files: parsed.get_all("input-file"),
        web_access,
        json_schema: parsed.get("json-schema").cloned(),
        gateway: parse_gateway_option(&parsed),
        json: parsed.get_bool("json") || parsed.get_bool("result-json"),
        result_json: parsed.get_bool("result-json"),
        verbose: parsed.get_bool("verbose"),
        replay_user_messages: parsed.get_bool("replay-user-messages"),
        read_only: parsed.get_bool("read-only") || parsed.get_bool("plan-only"),
        plan_only: parsed.get_bool("plan-only"),
        approve_each: parsed.get_bool("approve-each")
            || parsed
                .get("permission-mode")
                .map(|m| m == "ask")
                .unwrap_or(false),
        resume: parsed.get("resume").cloned(),
        session_id: parsed.get("session-id").cloned(),
        fork_session: parsed.get_bool("fork-session"),
        tool_executable: parsed.get("tool-executable").cloned(),
        tool_args: parsed.get_all("tool-arg"),
        tool_env: parsed.get_all("tool-env"),
        skip_default_safety_flags: parsed.get_bool("skip-default-safety-flags"),
        isolation,
        timeout,
        close_timeout,
        docker,
        screen_name: parsed.get("screen-name").cloned(),
        container_name: parsed.get("container-name").cloned(),
        dry_run: parsed.get_bool("dry-run"),
        detached,
        attached: !detached, // Default is attached unless detached is specified
        help: parsed.get_bool("help") || parsed.get_bool("h"),
    }
}

/// Collect the `--gateway-*` flags into a gateway launch option.
fn parse_gateway_option(parsed: &ParsedArgs) -> Option<GatewayOptions> {
    let base_url = parsed.get("gateway-base-url").cloned();
    let router = parsed.get("gateway-router").cloned();
    let token_env = parsed.get("gateway-token-env").cloned();
    // The last of --gateway-standalone-web-search / --no-... wins.
    let standalone_web_search = parsed
        .flags
        .iter()
        .rev()
        .find_map(|flag| match flag.as_str() {
            "gateway-standalone-web-search" => Some(true),
            "no-gateway-standalone-web-search" => Some(false),
            _ => None,
        });
    if base_url.is_none()
        && router.is_none()
        && token_env.is_none()
        && standalone_web_search.is_none()
    {
        return None;
    }
    Some(GatewayOptions {
        base_url,
        router,
        token_env: token_env.unwrap_or_default(),
        standalone_web_search,
    })
}

fn parse_docker_value(parsed: &ParsedArgs, key: &str) -> Option<String> {
    parsed
        .get(key)
        .cloned()
        .or_else(|| parsed.has_flag(key).then(String::new))
}

fn parse_generation_option<T: std::str::FromStr>(
    args: &ParsedArgs,
    key: &str,
    error: &str,
    errors: &mut Vec<String>,
) -> Option<T> {
    if !args.has_flag(key) {
        return None;
    }
    let value = match args.options.get(key).map(Vec::as_slice) {
        Some([value]) if !args.flags.iter().any(|flag| flag == key) => value.parse().ok(),
        _ => None,
    };
    if value.is_none() {
        errors.push(error.to_string());
    }
    value
}

/// Parse stop-agent CLI arguments
///
/// # Arguments
/// * `args` - Process arguments
///
/// # Returns
/// Parsed configuration
pub fn parse_stop_agent_args(args: &[String]) -> StopAgentOptions {
    let parsed = parse_args(args);

    StopAgentOptions {
        isolation: parsed.get("isolation").cloned(),
        screen_name: parsed.get("screen-name").cloned(),
        container_name: parsed.get("container-name").cloned(),
        dry_run: parsed.get_bool("dry-run"),
        help: parsed.get_bool("help") || parsed.get_bool("h"),
    }
}

/// Show start-agent help message
pub fn show_start_agent_help() {
    println!(
        r#"
Usage: start-agent [options]

Use --list-connectors or --connector ID --help for opt-in connections.
Options:
  --tool <name>                    CLI tool to use (e.g., 'claude') [required]
  --working-directory <path>       Working directory for the agent [required]
  --prompt <text>                  Prompt for the agent
  --prompt-file <path>             Read prompt input from a file
  --system-prompt <text>           System prompt for the agent
  --append-system-prompt <text>    Append to the default system prompt
  --model <model>                  Model to use (e.g., 'sonnet', 'opus', 'haiku')
  --fallback-model <model>         Fallback model when default is overloaded
  --reasoning-effort <level>       Native reasoning effort (claude --effort, codex
                                   model_reasoning_effort, opencode --variant)
  --max-output-tokens <count>      Native output token budget (claude, opencode)
  --temperature <number>           Native sampling temperature (agent)
  --mcp-config <path|json>         MCP servers config (claude, codex, qwen)
  --strict-mcp-config              Use only the --mcp-config servers (claude)
  --add-dir <dir>                  Extra directory the agent may access (repeatable;
                                   claude, codex, gemini, qwen)
  --attach <file>                  Attach a file to the prompt (repeatable;
                                   codex --image, opencode --file)
  --input-file <file>              Stage an input file for this run (repeatable)
  --[no-]web-access                Enable or disable native web tools
  --json-schema <json>             JSON Schema for the final answer (claude, qwen
                                   --json-schema; codex --output-schema)
  --gateway-base-url <url>         Route the tool through an API gateway (claude, codex,
                                   agent, opencode, pi); needs --gateway-token-env
  --gateway-router <origin>        link-assistant/router origin; the tool's service
                                   path is appended (claude, codex, agent, opencode, pi)
  --gateway-token-env <name>       Variable holding the gateway token; inherited by
                                   the tool, its value never reaches the command line
  --[no-]gateway-standalone-web-search
                                   The gateway serves Codex standalone web search
                                   (alpha/search); default on with --gateway-router
  --verbose                        Enable verbose mode
  --read-only                      Enforce native read-only mode (agent: --permission-mode readonly)
  --plan-only                      Enforce native planning mode (agent: --permission-mode plan)
  --approve-each                   Approve each command (ask mode); relayable for: claude, agent
  --permission-mode ask            Alias for --approve-each
  --resume <sessionId>             Resume a previous session by ID
  --session-id <uuid>              Use a specific session ID (must be valid UUID)
  --fork-session                   Create new session ID when resuming
  --replay-user-messages           Re-emit user messages on stdout (streaming mode)
  --tool-executable <path>         Override the tool executable path/name
  --tool-env <KEY=VALUE>           Add an environment variable for the tool (repeatable)
  --tool-arg <arg>                 Append a raw argument to the tool command (repeatable)
  --skip-default-safety-flags      Do not add default autonomous safety bypass flags
  --isolation <mode>               Isolation mode: none, screen, docker (default: none)
  --screen-name <name>             Screen session name (required for screen isolation)
  --container-name <name>          Container name (required for docker isolation)
  --docker-image <image>           Image with Bash and the tool (required for Docker)
  --docker-network <network>       Docker network or mode (e.g. none)
  --docker-memory <limit>          Docker memory limit (e.g. 512m)
  --docker-cpus <cpus>             Docker CPU limit (e.g. 1.5)
  --docker-arg <arg>               Extra docker run argument (repeatable)
  --docker-keep-container          Keep the container after it exits
  --result-json                     Print one JSON response with final text, tool calls and results
  --json                            Request native JSON events for result monitoring
  --timeout-ms <ms>                 Overall deadline for an attached run
  --close-timeout-ms <ms>           Result or input wait (default 60000, 0 immediate), also kill grace
  --detached                       Run in detached mode
  --dry-run                        Show command without executing
  --help, -h                       Show this help message

Examples:
  # Basic usage (no isolation)
  start-agent --tool claude --working-directory "/tmp/dir" --prompt "Hello"

  # With model selection
  start-agent --tool claude --working-directory "/tmp/dir" \
    --prompt "Hello" --model opus --fallback-model sonnet

  # Reasoning effort, MCP servers and an extra workspace directory
  start-agent --tool claude --working-directory "/tmp/dir" \
    --prompt "Hello" --reasoning-effort high \
    --mcp-config ./mcp.json --strict-mcp-config --add-dir ../shared

  # Through link-assistant/router; the token stays in ROUTER_TOKEN
  start-agent --tool codex --working-directory "/tmp/dir" \
    --prompt "Hello" --gateway-router https://router.example \
    --gateway-token-env ROUTER_TOKEN

  # Resume a session with fork
  start-agent --tool claude --working-directory "/tmp/dir" \
    --resume abc123 --fork-session

  # Read-only planning mode
  start-agent --tool claude --working-directory "/tmp/dir" \
    --prompt "Inspect this project" --read-only

  # With screen isolation (detached)
  start-agent --tool claude --working-directory "/tmp/dir" \
    --isolation screen --screen-name my-agent --detached

  # With docker isolation (attached)
  start-agent --tool claude --working-directory "/tmp/dir" \
    --isolation docker --container-name my-container --docker-image my-tool-image

  # Dry run
  start-agent --tool claude --working-directory "/tmp/dir" --dry-run
"#
    );
}

/// Show stop-agent help message
pub fn show_stop_agent_help() {
    println!(
        r#"
Usage: stop-agent [options]

Options:
  --isolation <mode>               Isolation mode: screen, docker [required]
  --screen-name <name>             Screen session name (required for screen isolation)
  --container-name <name>          Container name (required for docker isolation)
  --dry-run                        Show command without executing
  --help, -h                       Show this help message

Examples:
  # Stop screen session
  stop-agent --isolation screen --screen-name my-agent

  # Stop docker container
  stop-agent --isolation docker --container-name my-container

  # Dry run
  stop-agent --isolation screen --screen-name my-agent --dry-run
"#
    );
}

/// Validation result
#[derive(Debug, Clone)]
pub struct ValidationResult {
    pub valid: bool,
    pub errors: Vec<String>,
}

/// Check start-agent options before launching a tool.
pub fn validate_start_agent_options(options: &StartAgentOptions) -> ValidationResult {
    let mut errors = options.generation_option_errors.clone();
    if let Some(Err(error)) = options.max_output_tokens.map(validate_max_output_tokens) {
        errors.push(error.to_string());
    }
    if let Some(Err(error)) = options.temperature.map(validate_temperature) {
        errors.push(error.to_string());
    }

    if let Some(Err(error)) = options
        .gateway
        .as_ref()
        .map(|gateway| normalize_gateway(gateway, None))
    {
        errors.push(error);
    }

    if options.tool.is_none() {
        errors.push("--tool is required".to_string());
    }

    if options.working_directory.is_none() {
        errors.push("--working-directory is required".to_string());
    }

    if options.result_json
        && (options.detached || options.isolation == "screen" || options.approve_each)
    {
        errors.push(
            "--result-json requires a foreground run without screen or per-command approval".into(),
        );
    }
    if options.isolation == "screen" && options.screen_name.is_none() {
        errors.push("--screen-name is required for screen isolation".to_string());
    }

    if let Err(error) =
        validate_run_timeout(options.timeout, options.close_timeout, options.detached)
    {
        errors.push(error);
    }
    if options.isolation == "docker" {
        if options.container_name.is_none() {
            errors.push("--container-name is required for docker isolation".to_string());
        }
        if let Err(error) = options.docker.validate() {
            errors.push(error);
        }
    }

    if !["none", "screen", "docker"].contains(&options.isolation.as_str()) {
        errors.push("--isolation must be one of: none, screen, docker".to_string());
    }

    ValidationResult {
        valid: errors.is_empty(),
        errors,
    }
}

/// Validate stop-agent options
///
/// # Arguments
/// * `options` - Parsed options
///
/// # Returns
/// Validation result with valid flag and errors
pub fn validate_stop_agent_options(options: &StopAgentOptions) -> ValidationResult {
    let mut errors = Vec::new();

    if options.isolation.is_none() {
        errors.push("--isolation is required".to_string());
    }

    if let Some(ref isolation) = options.isolation {
        if !["screen", "docker"].contains(&isolation.as_str()) {
            errors.push("--isolation must be one of: screen, docker".to_string());
        }

        if isolation == "screen" && options.screen_name.is_none() {
            errors.push("--screen-name is required for screen isolation".to_string());
        }

        if isolation == "docker" && options.container_name.is_none() {
            errors.push("--container-name is required for docker isolation".to_string());
        }
    }

    ValidationResult {
        valid: errors.is_empty(),
        errors,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_args_basic_flags() {
        let args: Vec<String> = vec!["--foo".into(), "bar".into(), "--baz".into()];
        let result = parse_args(&args);

        assert_eq!(result.get("foo"), Some(&"bar".to_string()));
        assert!(result.has_flag("baz"));
    }

    #[test]
    fn test_parse_args_with_positional() {
        let args: Vec<String> = vec!["--foo".into(), "bar".into(), "positional1".into()];
        let result = parse_args(&args);

        assert_eq!(result.get("foo"), Some(&"bar".to_string()));
        assert_eq!(result.positional, vec!["positional1"]);
    }

    #[test]
    fn test_parse_start_agent_args_basic() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--prompt".into(),
            "Hello".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert_eq!(result.tool, Some("claude".to_string()));
        assert_eq!(result.working_directory, Some("/tmp/test".to_string()));
        assert_eq!(result.prompt, Some("Hello".to_string()));
        assert_eq!(result.isolation, "none");
    }

    #[test]
    fn test_parse_start_agent_args_with_isolation() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--isolation".into(),
            "screen".into(),
            "--screen-name".into(),
            "my-session".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert_eq!(result.isolation, "screen");
        assert_eq!(result.screen_name, Some("my-session".to_string()));
    }

    #[test]
    fn test_parse_start_agent_args_dry_run() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--dry-run".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert!(result.dry_run);
    }

    #[test]
    fn test_parse_start_agent_args_read_only() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--read-only".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert!(result.read_only);
    }

    #[test]
    fn test_parse_start_agent_args_with_raw_passthrough_options() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--tool-executable".into(),
            "/opt/claude".into(),
            "--tool-env".into(),
            "MCP_TIMEOUT=10000".into(),
            "--tool-env".into(),
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1".into(),
            "--tool-arg".into(),
            "--mcp-config".into(),
            "--tool-arg".into(),
            "/tmp/mcp.json".into(),
            "--skip-default-safety-flags".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert_eq!(result.tool_executable, Some("/opt/claude".to_string()));
        assert_eq!(
            result.tool_env,
            vec![
                "MCP_TIMEOUT=10000".to_string(),
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1".to_string()
            ]
        );
        assert_eq!(
            result.tool_args,
            vec!["--mcp-config".to_string(), "/tmp/mcp.json".to_string()]
        );
        assert!(result.skip_default_safety_flags);
    }

    #[test]
    fn test_parse_start_agent_args_approve_each() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--approve-each".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert!(result.approve_each);
    }

    #[test]
    fn test_parse_start_agent_args_permission_mode_ask_alias() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--permission-mode".into(),
            "ask".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert!(result.approve_each);
    }

    #[test]
    fn test_parse_start_agent_args_permission_mode_other_is_not_approve_each() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--permission-mode".into(),
            "default".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert!(!result.approve_each);
    }

    #[test]
    fn test_parse_start_agent_args_plan_only_alias() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--plan-only".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert!(result.read_only);
    }

    #[test]
    fn test_parse_start_agent_args_with_model_and_fallback_model() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--model".into(),
            "opus".into(),
            "--fallback-model".into(),
            "sonnet".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert_eq!(result.model, Some("opus".to_string()));
        assert_eq!(result.fallback_model, Some("sonnet".to_string()));
    }

    #[test]
    fn test_parse_start_agent_args_with_session_management_options() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--resume".into(),
            "abc123".into(),
            "--session-id".into(),
            "123e4567-e89b-12d3-a456-426614174000".into(),
            "--fork-session".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert_eq!(result.resume, Some("abc123".to_string()));
        assert_eq!(
            result.session_id,
            Some("123e4567-e89b-12d3-a456-426614174000".to_string())
        );
        assert!(result.fork_session);
    }

    #[test]
    fn test_parse_start_agent_args_with_append_system_prompt() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--system-prompt".into(),
            "You are helpful".into(),
            "--append-system-prompt".into(),
            "Extra instructions".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert_eq!(result.system_prompt, Some("You are helpful".to_string()));
        assert_eq!(
            result.append_system_prompt,
            Some("Extra instructions".to_string())
        );
    }

    #[test]
    fn test_parse_start_agent_args_with_prompt_file() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "codex".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--prompt-file".into(),
            "/tmp/prompt.txt".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert_eq!(result.prompt_file, Some("/tmp/prompt.txt".to_string()));
    }

    #[test]
    fn test_parse_start_agent_args_with_verbose_and_replay_user_messages() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
            "--verbose".into(),
            "--replay-user-messages".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert!(result.verbose);
        assert!(result.replay_user_messages);
    }

    #[test]
    fn test_parse_start_agent_args_defaults_for_new_options() {
        let args: Vec<String> = vec![
            "--tool".into(),
            "claude".into(),
            "--working-directory".into(),
            "/tmp/test".into(),
        ];
        let result = parse_start_agent_args(&args);

        assert!(!result.verbose);
        assert!(!result.replay_user_messages);
        assert!(!result.fork_session);
        assert!(result.model.is_none());
        assert!(result.fallback_model.is_none());
        assert!(result.resume.is_none());
        assert!(result.session_id.is_none());
        assert!(result.append_system_prompt.is_none());
        assert!(result.prompt_file.is_none());
    }

    #[test]
    fn test_parse_stop_agent_args_screen() {
        let args: Vec<String> = vec![
            "--isolation".into(),
            "screen".into(),
            "--screen-name".into(),
            "my-session".into(),
        ];
        let result = parse_stop_agent_args(&args);

        assert_eq!(result.isolation, Some("screen".to_string()));
        assert_eq!(result.screen_name, Some("my-session".to_string()));
    }

    #[test]
    fn test_validate_start_agent_options_valid() {
        let options = StartAgentOptions {
            tool: Some("claude".to_string()),
            working_directory: Some("/tmp/test".to_string()),
            isolation: "none".to_string(),
            ..Default::default()
        };
        let result = validate_start_agent_options(&options);

        assert!(result.valid);
        assert_eq!(result.errors, Vec::<String>::new());
    }

    #[test]
    fn test_validate_start_agent_options_missing_tool() {
        let options = StartAgentOptions {
            working_directory: Some("/tmp/test".to_string()),
            isolation: "none".to_string(),
            ..Default::default()
        };
        let result = validate_start_agent_options(&options);

        assert!(!result.valid);
        assert!(result.errors.iter().any(|e| e.contains("tool")));
    }

    #[test]
    fn test_validate_start_agent_options_screen_without_name() {
        let options = StartAgentOptions {
            tool: Some("claude".to_string()),
            working_directory: Some("/tmp/test".to_string()),
            isolation: "screen".to_string(),
            ..Default::default()
        };
        let result = validate_start_agent_options(&options);

        assert!(!result.valid);
        assert!(result.errors.iter().any(|e| e.contains("screen-name")));
    }

    #[test]
    fn test_validate_stop_agent_options_valid() {
        let options = StopAgentOptions {
            isolation: Some("screen".to_string()),
            screen_name: Some("my-session".to_string()),
            ..Default::default()
        };
        let result = validate_stop_agent_options(&options);

        assert!(result.valid);
        assert_eq!(result.errors, Vec::<String>::new());
    }

    #[test]
    fn test_validate_stop_agent_options_missing_isolation() {
        let options = StopAgentOptions::default();
        let result = validate_stop_agent_options(&options);

        assert!(!result.valid);
        assert!(result.errors.iter().any(|e| e.contains("isolation")));
    }
}
