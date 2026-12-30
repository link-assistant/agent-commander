//! CLI usage text.
/// Show start-agent help message
pub fn show_start_agent_help() {
    println!(
        r#"
Usage: start-agent [options]
Use --list-connectors or --connector ID --help for opt-in connections.

Configuration:
  --args-lino <text>               Leading LiNo object or list of argument strings
  --config <path>                  Add a Links Notation file (repeatable)
  --config-lino <text>             In-memory override (repeatable)
  --profile <name>                 Apply a named profile
  --trust-project-config           Load .agent-commander/config.lino in the working directory
  --no-config                      Skip global, project and environment discovery
  --check-config <path>            Check a standalone document and exit
  --show-config                    Print redacted settings and sources as LiNo and exit
  --format <lino|json>             Select the format of --check-config or --show-config
  --connector <name>               cli, app-server (Codex) or rpc (Pi)
  --protocol <name>                Connector protocol
  --transport <name>               Connector transport
  --endpoint <url>                 Attach to an OpenCode server
  --sandbox <mode>                 Codex mode or Gemini true/false
  --approval-mode <mode>           Codex approval policy

Options:
  --tool <name>                    CLI tool to use (e.g., 'claude') [required]
  --working-directory <path>       Working directory for the agent [required]
  --prompt <text>                  Prompt for the agent
  --prompt-file <path>             Read prompt input from a file
  --system-prompt <text>           System prompt for the agent
  --append-system-prompt <text>    Append to the default system prompt
  --model <model>                  Model to use (e.g., 'sonnet', 'opus', 'haiku')
  --fallback-model <model>         Fallback model when default is overloaded
  --reasoning-summary <mode>       Codex auto, concise, detailed or none
  --service-tier <tier>            Codex default, fast, flex or ultrafast
  --reasoning-effort <level>       Native reasoning effort (claude --effort, codex
                                   model_reasoning_effort, opencode --variant)
  --max-output-tokens <count>      Native output token budget (claude, opencode)
  --temperature <number>           Native sampling temperature (agent)
  --mcp-config <path|lino|json>    MCP servers config (claude, codex, qwen)
  --strict-mcp-config              Use only the --mcp-config servers (claude)
  --add-dir <dir>                  Extra directory the agent may access (repeatable;
                                   claude, codex, gemini, qwen)
  --attach <file>                  Attach a file to the prompt (repeatable;
                                   codex --image, opencode --file)
  --input-file <file>              Stage an input file for this run (repeatable)
  --[no-]web-access                Enable or disable native web tools
  --schema <lino|json>             Final answer schema for Claude, Qwen or Codex
  --lino-schema, --json-schema     Aliases for --schema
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
  --result, --result-lino           Print one LiNo response with final text, tool calls and results
  --result-json                     Print the same response as JSON
  --json                            Request native JSON events for result monitoring
  --timeout-ms <ms>                 Overall deadline for an attached run
  --close-timeout-ms <ms>           Result or input wait (default 60000, 0 immediate), also kill grace
  --background-wait-ms <ms>        Extra wait for background tasks
  --fail-fast-on-auth-error        Stop on a Claude authentication refusal
  --live-input                     Send the prompt in a native streaming input frame
  --detached                       Run in detached mode
  --dry-run                        Show command without executing
  --version, -v                    Show the package version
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
    --mcp-config ./mcp.lino --strict-mcp-config --add-dir ../shared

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
  --args-lino <text>               Leading LiNo object or list of argument strings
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
