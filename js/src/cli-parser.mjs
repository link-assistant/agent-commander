/**
 * Parse CLI arguments
 * Simple argument parser without external dependencies
 */

import { validateDockerOptions } from './docker.mjs';
import { validateTimeout } from './run-deadline.mjs';
import {
  normalizeGateway,
  validateMaxOutputTokens,
  validateTemperature,
} from './tools/launch-options.mjs';

const VALUE_OPTION_KEYS = new Set(['tool-arg', 'docker-arg']);
const NUMERIC_OPTION_KEYS = new Set([
  'max-output-tokens',
  'temperature',
  'timeout-ms',
  'close-timeout-ms',
]);
const EQUALS_OPTION_KEYS = new Set([
  ...NUMERIC_OPTION_KEYS,
  'docker-arg',
  'docker-image',
  'docker-network',
  'docker-memory',
  'docker-cpus',
  'input-file',
  'web-access',
]);
// Flags that never take a value, so they do not swallow the next argument.
const FLAG_OPTION_KEYS = new Set([
  'json',
  'result-json',
  'gateway-standalone-web-search',
  'docker-keep-container',
  'no-gateway-standalone-web-search',
]);

/**
 * Parse command line arguments
 * @param {string[]} args - Process arguments
 * @returns {Object} Parsed options
 */
export function parseArgs(args) {
  const options = {};
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (key === 'web-access' || key === 'no-web-access') {
        setOptionValue(
          options,
          'web-access',
          key === 'web-access' ? 'true' : 'false'
        );
        continue;
      }
      const equals = key.indexOf('=');
      if (equals !== -1 && EQUALS_OPTION_KEYS.has(key.slice(0, equals))) {
        setOptionValue(options, key.slice(0, equals), key.slice(equals + 1));
        continue;
      }
      const nextArg = args[i + 1];

      // Check if it's a flag (boolean) or has a value
      if (
        nextArg &&
        !FLAG_OPTION_KEYS.has(key) &&
        (!nextArg.startsWith('--') || VALUE_OPTION_KEYS.has(key))
      ) {
        setOptionValue(options, key, nextArg);
        i++; // Skip next arg as it's the value
      } else if (NUMERIC_OPTION_KEYS.has(key) || key === 'input-file') {
        setOptionValue(options, key, true);
      } else {
        options[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }

  options._positional = positional;
  return options;
}

/**
 * Set an option value while preserving repeated options.
 * @param {Object} options - Parsed options
 * @param {string} key - Option key
 * @param {string|boolean} value - Option value or a missing-value marker
 */
function setOptionValue(options, key, value) {
  if (options[key] === undefined) {
    options[key] = value;
  } else if (Array.isArray(options[key])) {
    options[key].push(value);
  } else {
    options[key] = [options[key], value];
  }
}

/**
 * Get all values for a repeated option.
 * @param {Object} parsed - Parsed options
 * @param {string} key - Option key
 * @returns {string[]} Option values
 */
function getOptionValues(parsed, key) {
  const value = parsed[key];
  if (value === undefined || value === true) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

/**
 * Parse a numeric flag while retaining invalid and missing values for validation.
 * @param {string|boolean|string[]|undefined} value - Parsed flag
 * @param {RegExp} pattern - Accepted syntax
 * @returns {number|undefined} Numeric value or NaN for an invalid flag
 */
function parseNumberOption(value, pattern) {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'string' && pattern.test(value) ? Number(value) : NaN;
}

/**
 * Read `--gateway-standalone-web-search` / `--no-gateway-standalone-web-search`;
 * the last one given wins.
 * @param {string[]} args - Process arguments
 * @returns {boolean|undefined} The requested value, or undefined for the default
 */
function parseStandaloneWebSearchFlag(args) {
  let value;
  for (const arg of args) {
    if (arg === '--gateway-standalone-web-search') {
      value = true;
    } else if (arg === '--no-gateway-standalone-web-search') {
      value = false;
    }
  }
  return value;
}

/**
 * Collect the `--gateway-*` flags into a `gateway` launch option.
 * @param {Object} parsed - Parsed options
 * @param {string[]} args - Process arguments (flag order decides the search flag)
 * @returns {Object|undefined} `{ baseUrl, router, tokenEnv, standaloneWebSearch }` when any flag is set
 */
function parseGatewayOption(parsed, args) {
  const baseUrl = parsed['gateway-base-url'];
  const router = parsed['gateway-router'];
  const tokenEnv = parsed['gateway-token-env'];
  const standaloneWebSearch = parseStandaloneWebSearchFlag(args);
  if (
    baseUrl === undefined &&
    router === undefined &&
    tokenEnv === undefined &&
    standaloneWebSearch === undefined
  ) {
    return undefined;
  }
  const gateway = { baseUrl, router, tokenEnv };
  if (standaloneWebSearch !== undefined) {
    gateway.standaloneWebSearch = standaloneWebSearch;
  }
  return gateway;
}

/**
 * Collect the read-only, plan-only and approve-each permission flags.
 * @param {Object} parsed - Parsed options
 * @returns {{readOnly: boolean, planOnly: boolean, approveEach: boolean}}
 */
function parsePermissionFlags(parsed) {
  return {
    readOnly: parsed['read-only'] || parsed['plan-only'] || false,
    planOnly: parsed['plan-only'] || false,
    approveEach:
      parsed['approve-each'] || parsed['permission-mode'] === 'ask' || false,
  };
}

/**
 * Parse start-agent CLI arguments
 * @param {string[]} args - Process arguments
 * @returns {Object} Parsed configuration
 */
export function parseStartAgentArgs(args) {
  const parsed = parseArgs(args);
  const webAccess = getOptionValues(parsed, 'web-access').at(-1);

  return {
    tool: parsed.tool,
    workingDirectory: parsed['working-directory'],
    prompt: parsed.prompt,
    promptFile: parsed['prompt-file'],
    systemPrompt: parsed['system-prompt'],
    appendSystemPrompt: parsed['append-system-prompt'],
    model: parsed.model,
    fallbackModel: parsed['fallback-model'],
    reasoningEffort: parsed['reasoning-effort'],
    maxOutputTokens: parseNumberOption(parsed['max-output-tokens'], /^\+?\d+$/),
    temperature: parseNumberOption(
      parsed.temperature,
      /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
    ),
    mcpConfig: parsed['mcp-config'],
    strictMcpConfig: parsed['strict-mcp-config'] || false,
    additionalDirectories: getOptionValues(parsed, 'add-dir'),
    attachments: getOptionValues(parsed, 'attach'),
    inputFiles: [parsed['input-file']]
      .flat()
      .filter((value) => value !== undefined),
    webAccess:
      webAccess === 'true' ? true : webAccess === 'false' ? false : webAccess,
    json: [parsed.json, parsed['result-json']].includes(true),
    resultJson: parsed['result-json'] === true,
    jsonSchema: parsed['json-schema'],
    gateway: parseGatewayOption(parsed, args),
    verbose: parsed.verbose || false,
    replayUserMessages: parsed['replay-user-messages'] || false,
    ...parsePermissionFlags(parsed),
    resume: parsed.resume,
    sessionId: parsed['session-id'],
    forkSession: parsed['fork-session'] || false,
    toolExecutable: parsed['tool-executable'],
    toolArgs: getOptionValues(parsed, 'tool-arg'),
    toolEnv: getOptionValues(parsed, 'tool-env'),
    skipDefaultSafetyFlags: parsed['skip-default-safety-flags'] || false,
    timeoutMs: parseNumberOption(parsed['timeout-ms'], /^\d+$/),
    closeTimeoutMs: parseNumberOption(parsed['close-timeout-ms'], /^\d+$/),
    isolation: parsed.isolation || parsed.isolated || 'none',
    dockerImage: parsed['docker-image'],
    dockerNetwork: parsed['docker-network'],
    dockerMemory: parsed['docker-memory'],
    dockerCpus: parsed['docker-cpus'],
    dockerArgs:
      parsed['docker-arg'] === true
        ? [true]
        : getOptionValues(parsed, 'docker-arg'),
    dockerKeepContainer: parsed['docker-keep-container'] === true,
    screenName: parsed['screen-name'],
    containerName: parsed['container-name'],
    dryRun: parsed['dry-run'] || false,
    detached: parsed.detached || false,
    attached: !parsed.detached, // Default is attached unless detached is specified
    help: parsed.help || parsed.h || false,
  };
}

/**
 * Parse stop-agent CLI arguments
 * @param {string[]} args - Process arguments
 * @returns {Object} Parsed configuration
 */
export function parseStopAgentArgs(args) {
  const parsed = parseArgs(args);

  return {
    isolation: parsed.isolation,
    screenName: parsed['screen-name'],
    containerName: parsed['container-name'],
    dryRun: parsed['dry-run'] || false,
    help: parsed.help || parsed.h || false,
  };
}

/**
 * Show start-agent help message
 */
export function showStartAgentHelp() {
  console.log(`
Usage: start-agent [options]

Explicit connections (optional, use --connector ID --help for details)
  --list-connectors                List routes and capabilities as JSON
  --connector <id>                 Select a route, or auto for opt-in selection
  --connector-config <file>        Read connector defaults from JSON
  --probe-connector                Probe the selected route without a prompt
  --connector-stdio                Exchange JSONL commands and events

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
  start-agent --tool claude --working-directory "/tmp/dir" \\
    --prompt "Hello" --model opus --fallback-model sonnet

  # Reasoning effort, MCP servers and an extra workspace directory
  start-agent --tool claude --working-directory "/tmp/dir" \\
    --prompt "Hello" --reasoning-effort high \\
    --mcp-config ./mcp.json --strict-mcp-config --add-dir ../shared

  # Through link-assistant/router; the token stays in ROUTER_TOKEN
  start-agent --tool codex --working-directory "/tmp/dir" \\
    --prompt "Hello" --gateway-router https://router.example \\
    --gateway-token-env ROUTER_TOKEN

  # Resume a session with fork
  start-agent --tool claude --working-directory "/tmp/dir" \\
    --resume abc123 --fork-session

  # Read-only planning mode
  start-agent --tool claude --working-directory "/tmp/dir" \\
    --prompt "Inspect this project" --read-only

  # Per-command approval (ask mode)
  start-agent --tool agent --working-directory "/tmp/dir" \\
    --prompt "Refactor this file" --approve-each

  # With screen isolation (detached)
  start-agent --tool claude --working-directory "/tmp/dir" \\
    --isolation screen --screen-name my-agent --detached

  # With docker isolation (attached)
  start-agent --tool claude --working-directory "/tmp/dir" \\
    --isolation docker --container-name my-container --docker-image my-tool-image

  # Dry run
  start-agent --tool claude --working-directory "/tmp/dir" --dry-run
`);
}

/**
 * Show stop-agent help message
 */
export function showStopAgentHelp() {
  console.log(`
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
`);
}

function validateRunOptions(options, errors) {
  if (
    options.resultJson &&
    (options.detached || options.isolation === 'screen' || options.approveEach)
  ) {
    errors.push(
      '--result-json requires a foreground run without screen or per-command approval'
    );
  }
  if (
    options.inputFiles?.some((file) => typeof file !== 'string' || !file.trim())
  ) {
    errors.push('--input-file requires a path');
  }
  if (
    options.webAccess !== undefined &&
    typeof options.webAccess !== 'boolean'
  ) {
    errors.push('--web-access must be true or false');
  }
}

/**
 * Validate start-agent options
 * @param {Object} options - Parsed options
 * @returns {Object} Validation result with { valid: boolean, errors: string[] }
 */
export function validateStartAgentOptions(options) {
  const errors = [];
  validateRunOptions(options, errors);

  for (const [validate, value] of [
    [validateMaxOutputTokens, options.maxOutputTokens],
    [validateTemperature, options.temperature],
  ]) {
    try {
      validate(value);
    } catch (error) {
      errors.push(error.message);
    }
  }

  if (options.gateway !== undefined) {
    try {
      normalizeGateway(options.gateway);
    } catch (error) {
      errors.push(error.message);
    }
  }

  if (!options.tool) {
    errors.push('--tool is required');
  }

  if (!options.workingDirectory) {
    errors.push('--working-directory is required');
  }

  if (options.isolation === 'screen' && !options.screenName) {
    errors.push('--screen-name is required for screen isolation');
  }

  try {
    validateTimeout(options.timeoutMs, '--timeout-ms');
    validateTimeout(options.closeTimeoutMs, '--close-timeout-ms', 0);
    if (options.timeoutMs !== undefined && options.detached) {
      errors.push('--timeout-ms requires an attached run');
    }
    validateDockerStart(options, errors);
  } catch (error) {
    errors.push(error.message);
  }

  if (
    options.isolation &&
    !['none', 'screen', 'docker'].includes(options.isolation)
  ) {
    errors.push('--isolation must be one of: none, screen, docker');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

function validateDockerStart(options, errors) {
  if (options.isolation === 'docker') {
    if (typeof options.containerName !== 'string' || !options.containerName) {
      errors.push('--container-name is required for docker isolation');
    }
    validateDockerOptions(options);
  }
}

/**
 * Validate stop-agent options
 * @param {Object} options - Parsed options
 * @returns {Object} Validation result with { valid: boolean, errors: string[] }
 */
export function validateStopAgentOptions(options) {
  const errors = [];

  if (!options.isolation) {
    errors.push('--isolation is required');
  }

  if (options.isolation && !['screen', 'docker'].includes(options.isolation)) {
    errors.push('--isolation must be one of: screen, docker');
  }

  if (options.isolation === 'screen' && !options.screenName) {
    errors.push('--screen-name is required for screen isolation');
  }

  if (options.isolation === 'docker' && !options.containerName) {
    errors.push('--container-name is required for docker isolation');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
