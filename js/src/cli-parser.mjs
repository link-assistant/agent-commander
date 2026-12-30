/**
 * Parse CLI arguments
 * Simple argument parser without external dependencies
 */

import { booleans, optionKeys, otherResultFormat } from './config/settings.mjs';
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
  'background-wait-ms',
]);
const CONFIG_VALUES = [
  'config',
  'config-lino',
  'profile',
  'check-config',
  'format',
  'connector',
  'protocol',
  'transport',
  'endpoint',
  'sandbox',
  'approval-mode',
];
const REQUIRED_VALUES = new Set([
  ...NUMERIC_OPTION_KEYS,
  ...CONFIG_VALUES,
  'input-file',
]);
const EQUALS_OPTION_KEYS = new Set([
  ...CONFIG_VALUES,
  ...optionKeys,
  'tool',
  'working-directory',
  'permission-mode',
]);
// Flags that never take a value, so they do not swallow the next argument.
const FLAG_OPTION_KEYS = new Set([
  'help',
  'h',
  'version',
  'show-config',
  'no-config',
  'trust-project-config',
  'json',
  'result-json',
  'gateway-standalone-web-search',
  'docker-keep-container',
  'no-gateway-standalone-web-search',
]);

const START_KEYS = new Set([
  ...EQUALS_OPTION_KEYS,
  ...FLAG_OPTION_KEYS,
  'isolated',
]);

function optionKey(arg, onUnknown) {
  const key = arg
    .slice(2)
    .replace(/^(?:lino-)?schema(?==|$)/, 'json-schema')
    .replace(/^result(?==|$)/, 'result-lino');
  const [name] = key.split('=');
  if (
    !onUnknown ||
    START_KEYS.has(key) ||
    (key.includes('=') && EQUALS_OPTION_KEYS.has(name)) ||
    (key.startsWith('no-') && booleans.has(key.slice(3)))
  ) {
    return key;
  }
  onUnknown(new Error(`unknown option '${arg.split('=')[0]}'`));
  return key;
}

/**
 * Parse command line arguments
 * @param {string[]} args - Process arguments
 * @param {Function} [onUnknown] - Check start-agent options and short flags
 * @returns {Object} Parsed options
 */
export function parseArgs(args, onUnknown) {
  const options = {};
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const arg = onUnknown ? shortOption(args[i]) : args[i];

    if (arg.startsWith('--')) {
      const key = optionKey(arg, onUnknown);
      if (key === 'web-access' || key === 'no-web-access') {
        setOptionValue(
          options,
          'web-access',
          key === 'web-access' ? 'true' : 'false'
        );
        continue;
      }
      if (parseBooleanFlag(options, key)) {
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
      } else if (REQUIRED_VALUES.has(key)) {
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

function shortOption(arg) {
  if (arg === '-v' || arg === '-h') {
    return arg === '-v' ? '--version' : '--help';
  }
  if (/^-[^-]/.test(arg)) {
    throw new Error(`unknown option '${arg.split('=')[0]}'`);
  }
  return arg;
}

function parseBooleanFlag(options, key) {
  if (key.startsWith('no-') && booleans.has(key.slice(3))) {
    options[key.slice(3)] = false;
    return true;
  }
  const [name, value, ...extra] = key.split('=');
  if (!booleans.has(name) || name === 'web-access') {
    return false;
  }
  if (
    extra.length ||
    (value !== undefined && !['true', 'false'].includes(value))
  ) {
    throw new Error(`--${name} expects true or false`);
  }
  const other = otherResultFormat(name);
  if (other && value !== 'false') {
    delete options[other];
  }
  options[name] = value !== 'false';
  return true;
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
 * Collect the `--gateway-*` flags into a `gateway` launch option.
 * @param {Object} parsed - Parsed options
 * @returns {Object|undefined} `{ baseUrl, router, tokenEnv, standaloneWebSearch }` when any flag is set
 */
function parseGatewayOption(parsed) {
  const baseUrl = parsed['gateway-base-url'];
  const router = parsed['gateway-router'];
  const tokenEnv = parsed['gateway-token-env'];
  const standaloneWebSearch = parsed['gateway-standalone-web-search'];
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
 * @param {boolean} [explicitOnly] - Omit implied defaults and group native options for merging
 * @param {Function} [onUnknown] - Defer connector-specific options to the host parser
 * @returns {Object} Parsed configuration
 */
export function parseStartAgentArgs(
  args,
  explicitOnly = false,
  onUnknown = (error) => {
    throw error;
  }
) {
  const parsed = parseArgs(args, onUnknown);
  if (parsed.version) {
    return { version: true };
  }
  return startConfiguration(parsed, explicitOnly);
}

function startConfiguration(parsed, explicitOnly) {
  const webAccess = getOptionValues(parsed, 'web-access').at(-1);

  const options = {
    ...configurationArgs(parsed),
    tool: parsed.tool,
    workingDirectory: parsed['working-directory'],
    prompt: parsed.prompt,
    promptFile: parsed['prompt-file'],
    systemPrompt: parsed['system-prompt'],
    appendSystemPrompt: parsed['append-system-prompt'],
    model: parsed.model,
    fallbackModel: parsed['fallback-model'],
    reasoningEffort: parsed['reasoning-effort'],
    reasoningSummary: parsed['reasoning-summary'],
    serviceTier: parsed['service-tier'],
    maxOutputTokens: parseNumberOption(parsed['max-output-tokens'], /^\+?\d+$/),
    temperature: parseNumberOption(
      parsed.temperature,
      /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
    ),
    mcpConfig: parsed['mcp-config'],
    strictMcpConfig: parsed['strict-mcp-config'] === true,
    additionalDirectories: getOptionValues(parsed, 'add-dir'),
    attachments: getOptionValues(parsed, 'attach'),
    inputFiles: [parsed['input-file']]
      .flat()
      .filter((value) => value !== undefined),
    webAccess:
      webAccess === 'true' ? true : webAccess === 'false' ? false : webAccess,
    json: [parsed.json, parsed['result-json'], parsed['result-lino']].includes(
      true
    ),
    resultLino: parsed['result-lino'],
    resultJson: parsed['result-json'] === true,
    jsonSchema: parsed['json-schema'],
    gateway: parseGatewayOption(parsed),
    verbose: parsed.verbose === true,
    replayUserMessages: parsed['replay-user-messages'] === true,
    ...parsePermissionFlags(parsed),
    resume: parsed.resume,
    sessionId: parsed['session-id'],
    forkSession: parsed['fork-session'] === true,
    toolExecutable: parsed['tool-executable'],
    toolArgs: getOptionValues(parsed, 'tool-arg'),
    toolEnv: getOptionValues(parsed, 'tool-env'),
    skipDefaultSafetyFlags: parsed['skip-default-safety-flags'] || false,
    timeoutMs: parseNumberOption(parsed['timeout-ms'], /^\d+$/),
    backgroundWaitMs: parseNumberOption(parsed['background-wait-ms'], /^\d+$/),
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
    attached: parsed.attached ?? !parsed.detached,
    help: parsed.help || parsed.h || false,
  };
  return explicitOnly ? explicitStartOptions(parsed, options) : options;
}

function configurationArgs(parsed) {
  for (const key of CONFIG_VALUES) {
    if (
      [parsed[key]].flat().some((value) => value === true || value === '') ||
      (Array.isArray(parsed[key]) && !['config', 'config-lino'].includes(key))
    ) {
      throw new Error(`--${key} requires a value`);
    }
  }
  if (parsed.format && !['json', 'lino'].includes(parsed.format)) {
    throw new Error('--format expects lino or json');
  }
  const sandbox = ['true', 'false'].includes(parsed.sandbox)
    ? parsed.sandbox === 'true'
    : parsed.sandbox;
  return {
    configFiles: getOptionValues(parsed, 'config'),
    configLino: getOptionValues(parsed, 'config-lino'),
    format: parsed.format ?? (parsed.json ? 'json' : undefined),
    checkConfig: parsed['check-config'],
    showConfig: parsed['show-config'],
    profile: parsed.profile,
    discoverConfig: !parsed['no-config'],
    trustProjectConfig: parsed['trust-project-config'],
    connector: parsed.connector,
    protocol: parsed.protocol,
    transport: parsed.transport,
    endpoint: parsed.endpoint,
    approvalMode: parsed['approval-mode'],
    sandbox,
    liveInput: parsed['live-input'],
    handleSignals: parsed['handle-signals'],
    failFastOnAuthError: parsed['fail-fast-on-auth-error'],
  };
}

// Keep parseStartAgentArgs' public defaults for existing callers. A launcher
// merging documents needs only flags the caller actually supplied.
function explicitStartOptions(parsed, options) {
  // Implications are applied after the merge, so a request to plan cannot
  // disguise an independent read-only policy or replace its provenance.
  options.readOnly = parsed['read-only'];
  options.json = parsed.json;
  for (const [name, value] of Object.entries(options)) {
    const key = name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
    if (
      value === undefined ||
      (Array.isArray(value) && !value.length) ||
      (value === false &&
        booleans.has(key) &&
        parsed[key] === undefined &&
        key !== 'web-access')
    ) {
      delete options[name];
    }
  }
  if (!parsed.isolation && !parsed.isolated) {
    delete options.isolation;
  }
  if (parsed.attached === undefined) {
    delete options.attached;
  }
  const toolOptions = {};
  for (const name of [
    'appendSystemPrompt',
    'fallbackModel',
    'verbose',
    'replayUserMessages',
    'sessionId',
    'forkSession',
    'toolExecutable',
    'toolArgs',
    'toolEnv',
    'skipDefaultSafetyFlags',
  ]) {
    if (options[name] !== undefined) {
      toolOptions[
        {
          toolExecutable: 'executable',
          toolArgs: 'extraArgs',
          toolEnv: 'extraEnv',
        }[name] ?? name
      ] = options[name];
      delete options[name];
    }
  }
  return { ...options, toolOptions };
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
  --list-connectors                List routes and capabilities as LiNo
  --connector <id>                 Select a route, or auto for opt-in selection
  --connector-config <file>        Read LiNo or JSON connector defaults
  --probe-connector                Probe the selected route without a prompt
  --connector-stdio                Exchange LiNo records (--format json for JSONL)

Options:
  --tool <name>                    CLI tool to use (e.g., 'claude') [required]
  --working-directory <path>       Working directory for the agent [required]
  --config <path>                  Apply a Links Notation file (repeatable)
  --config-lino <text>             Inline LiNo overrides (repeatable)
  --profile <name>                 Select a named configuration profile
  --no-config                      Disable global, project and environment discovery
  --trust-project-config           Read .agent-commander/config.lino in the working directory
  --check-config <path>            Validate one file without launching
  --show-config                    Inspect redacted effective settings and sources
  --args-lino <document>           Leading LiNo argument object or list
  --format <lino|json>             Commander output format (default lino)
  --protocol <name>                stdio, json-rpc, rpc or http
  --transport <name>               stdio or http
  --endpoint <url>                 Attach OpenCode to an HTTP(S) server
  --sandbox <mode>                 Codex sandbox mode or Gemini true/false
  --approval-mode <mode>           Codex approval policy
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
  --result, --result-lino           Print one LiNo response with final text and tool activity
  --result-json                     Print one JSON response with final text, tool calls and results
  --json                            Request native JSON events for result monitoring
  --timeout-ms <ms>                 Overall deadline for an attached run
  --close-timeout-ms <ms>           Result or input wait (default 60000, 0 immediate), also kill grace
  --background-wait-ms <ms>        Extra wait for background tasks
  --detached                       Run in detached mode
  --dry-run                        Show command without executing
  --version, -v                    Show the package version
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
    --mcp-config ./mcp.lino --strict-mcp-config --add-dir ../shared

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
    (options.resultJson || options.resultLino) &&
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
    validateTimeout(options.backgroundWaitMs, '--background-wait-ms', 0);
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
