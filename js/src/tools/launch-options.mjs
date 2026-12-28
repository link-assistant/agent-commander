import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseNotation } from '../notation.mjs';
import { validateWebAccess } from '../web-access.mjs';
/**
 * Shared launch options and their native tool capabilities.
 */

const EFFORT_PATTERN = /^[A-Za-z0-9_-]+$/;
const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/;

/**
 * Validate a requested output budget.
 * @param {number|null|undefined} value - Maximum output tokens
 */
export function validateMaxOutputTokens(value) {
  if (
    value !== undefined &&
    value !== null &&
    (!Number.isSafeInteger(value) || value < 1)
  ) {
    throw new TypeError('--max-output-tokens must be a positive safe integer');
  }
}

/**
 * Validate a requested sampling temperature.
 * @param {number|null|undefined} value - Sampling temperature
 */
export function validateTemperature(value) {
  if (
    value !== undefined &&
    value !== null &&
    (!Number.isFinite(value) || value < 0)
  ) {
    throw new TypeError('--temperature must be a finite non-negative number');
  }
}

/**
 * Validate a reasoning effort / variant name.
 * @param {string} reasoningEffort - Effort level
 * @returns {string} The effort level
 */
export function normalizeReasoningEffort(reasoningEffort) {
  const value = String(reasoningEffort);
  if (!EFFORT_PATTERN.test(value)) {
    throw new Error(
      `Invalid reasoning effort "${value}". Use a level name such as low, medium or high.`
    );
  }
  return value;
}

/**
 * Normalize a path list option: one path or an array of non-empty paths.
 * @param {string|string[]|undefined} value - Path or paths
 * @param {string} name - Option name for error messages
 * @returns {string[]} Paths
 */
function normalizePathList(value, name) {
  if (value === undefined || value === null) {
    return [];
  }
  return (Array.isArray(value) ? value : [value]).map((item) => {
    const path = String(item);
    if (!path) {
      throw new Error(`${name} entries must not be empty`);
    }
    return path;
  });
}

/**
 * Normalize the extra workspace directories.
 * @param {string|string[]|undefined} additionalDirectories - Directories
 * @returns {string[]} Directories
 */
export function normalizeAdditionalDirectories(additionalDirectories) {
  return normalizePathList(additionalDirectories, 'additionalDirectories');
}

/**
 * Normalize the files attached to the prompt (images for Codex, any file for
 * OpenCode). Relative paths resolve against the working directory.
 * @param {string|string[]|undefined} attachments - File paths
 * @returns {string[]} File paths
 */
export function normalizeAttachments(attachments) {
  return normalizePathList(attachments, 'attachments');
}

/**
 * Serialize the JSON Schema the final answer must match (Claude and Qwen
 * `--json-schema`, Codex `--output-schema`).
 *
 * A top-level `$schema` dialect declaration is dropped (issue #68): Claude
 * Code validates the schema with a default Ajv instance that knows only
 * draft-07, so the draft 2020-12 URI that zod 4 `z.toJSONSchema()` writes is
 * refused (`no schema with key or ref ".../draft/2020-12/schema"`). The
 * declaration means nothing to the CLIs; nested `$schema` keys are kept.
 * @param {string|Object} jsonSchema - Schema object, LiNo or JSON text
 * @returns {string} Compact JSON text
 */
export function jsonSchemaArg(jsonSchema) {
  let schema = jsonSchema;
  if (typeof schema === 'string') {
    try {
      schema = schema.trimStart().startsWith('(')
        ? parseNotation(schema)
        : JSON.parse(schema);
    } catch (error) {
      throw new Error('jsonSchema is not valid JSON or Links Notation', {
        cause: error,
      });
    }
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new TypeError(
      'jsonSchema must be a JSON Schema object, LiNo or JSON text'
    );
  }
  const withoutDialect = { ...schema };
  delete withoutDialect.$schema;
  return JSON.stringify(withoutDialect);
}

/** Convert explicit LiNo arguments and .lino files at the native boundary. */
export function isLinoSetting(value) {
  return (
    typeof value === 'string' &&
    (value.trimStart().startsWith('(') || value.endsWith('.lino'))
  );
}

export function readLinoSetting(value, workingDirectory = '.') {
  let text = value;
  if (!value.trimStart().startsWith('(')) {
    const path = resolve(workingDirectory, value);
    if (!statSync(path).isFile()) {
      throw new Error('Expected a regular .lino file');
    }
    text = readFileSync(path, 'utf8');
  }
  try {
    return parseNotation(text);
  } catch {
    throw new Error('Invalid Links Notation setting');
  }
}

/**
 * The `--mcp-config` value for tools that take a path or inline JSON
 * (Claude Code, Qwen Code). Objects are serialized to inline JSON.
 * @param {string|Object} mcpConfig - Path, inline JSON or `{mcpServers}` object
 * @returns {string} CLI value
 */
export function mcpConfigArg(mcpConfig, workingDirectory) {
  if (isLinoSetting(mcpConfig)) {
    const config = readLinoSetting(mcpConfig, workingDirectory);
    mcpServersFromConfig(config, 'mcp-config');
    return JSON.stringify(config);
  }
  if (typeof mcpConfig === 'string') {
    if (!mcpConfig) {
      throw new Error('mcpConfig must not be empty');
    }
    return mcpConfig;
  }
  if (mcpConfig && typeof mcpConfig === 'object' && !Array.isArray(mcpConfig)) {
    return JSON.stringify(mcpConfig);
  }
  throw new TypeError(
    'mcpConfig must be a file path, an inline JSON string or a {mcpServers} object'
  );
}

/**
 * Read the `mcpServers` map from an object or inline JSON string.
 * @param {string|Object} mcpConfig - MCP configuration
 * @param {string} tool - Tool name for error messages
 * @returns {Object} Server name → server definition
 */
export function mcpServersFromConfig(mcpConfig, tool) {
  let config = mcpConfig;
  if (typeof config === 'string') {
    if (!config.trim().startsWith('{')) {
      throw new Error(
        `Tool "${tool}" takes MCP servers as config overrides, not a file path. Pass mcpConfig as a {mcpServers} object, LiNo or inline JSON.`
      );
    }
    config = JSON.parse(config);
  }
  const servers = config?.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error('mcpConfig must contain an mcpServers object');
  }
  return servers;
}

/**
 * Encode a TOML key segment.
 * @param {string} key - Key
 * @returns {string} Bare or quoted key
 */
function tomlKey(key) {
  return TOML_BARE_KEY.test(key) ? key : JSON.stringify(key);
}

/**
 * Encode a JSON value as an inline TOML value. JSON string escapes are a
 * subset of TOML basic-string escapes, so strings reuse JSON.stringify.
 * @param {*} value - JSON value
 * @returns {string} TOML value
 */
export function toTomlValue(value) {
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('TOML values must be finite numbers');
    }
    return String(value);
  }
  if (typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(toTomlValue).join(', ')}]`;
  }
  if (value && typeof value === 'object') {
    const fields = Object.entries(value)
      .filter(([, item]) => item !== undefined && item !== null)
      .map(([key, item]) => `${tomlKey(key)} = ${toTomlValue(item)}`);
    return `{${fields.join(', ')}}`;
  }
  throw new Error(`Cannot encode ${value} as a TOML value`);
}

/**
 * Translate a Claude-style `{mcpServers}` map into one Codex `-c` override.
 * `headers` becomes Codex's `http_headers`; the transport `type` is implied
 * by `command` (stdio) or `url` (streamable HTTP) and is dropped. Codex
 * merges the table into the servers from config.toml (checked with codex
 * 0.163 `mcp list --json`), and a quoted name only works inside the table:
 * the dotted `-c` key path keeps the quotes as part of the name.
 * @param {string|Object} mcpConfig - MCP configuration
 * @returns {string} `mcp_servers={...}` override value
 */
export function codexMcpServersOverride(mcpConfig, workingDirectory) {
  const servers = mcpServersFromConfig(
    isLinoSetting(mcpConfig)
      ? readLinoSetting(mcpConfig, workingDirectory)
      : mcpConfig,
    'codex'
  );
  const table = {};
  for (const [name, server] of Object.entries(servers)) {
    if (!server || typeof server !== 'object' || Array.isArray(server)) {
      throw new Error(`MCP server "${name}" must be an object`);
    }
    const { headers, ...rest } = server;
    delete rest.type;
    table[name] = headers ? { ...rest, http_headers: headers } : rest;
  }
  return `mcp_servers=${toTomlValue(table)}`;
}

/**
 * Paths of the link-assistant/router service per tool: `gateway.router`
 * names the router origin and each tool appends its own path.
 */
export const ROUTER_SERVICE_PATHS = Object.freeze({
  claude: '/api/services/anthropic',
  codex: '/api/services/codex/v1',
  agent: '/api/services/openai/v1',
  opencode: '/api/services/openai/v1',
  pi: '/api/services/openai/v1',
});

/**
 * Codex provider id used for the gateway (`-c model_providers.<id>...`);
 * Codex does not let `-c` redefine its built-in ids (`openai`, `ollama`, ...).
 */
export const CODEX_GATEWAY_PROVIDER_ID = 'agent_commander_gateway';

/**
 * Credentials the tool would prefer over the gateway token. Claude Code picks
 * cloud providers, then `ANTHROPIC_AUTH_TOKEN`, then `ANTHROPIC_API_KEY`, and
 * only then `apiKeyHelper`, so they are removed from the tool's environment.
 */
export const CLAUDE_GATEWAY_UNSET_ENV = Object.freeze([
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
]);

const GATEWAY_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Validate a gateway URL: http(s), a host, and no credentials, query,
 * fragment or whitespace, so no secret can reach the command line. Trailing
 * slashes are removed.
 * @param {string} value - URL
 * @param {string} name - Option name for errors
 * @returns {string} Normalized URL
 */
function normalizeGatewayUrl(value, name) {
  const error = `${name} must be an http(s) URL without credentials, query or fragment`;
  const scheme = typeof value === 'string' && /^https?:\/\//i.exec(value);
  if (!scheme) {
    throw new TypeError(error);
  }
  const authority = value.slice(scheme[0].length).split('/')[0];
  const portIndex = authority.lastIndexOf(':');
  const host = portIndex === -1 ? authority : authority.slice(0, portIndex);
  if (
    host === '' ||
    authority.includes('@') ||
    value.includes('?') ||
    value.includes('#') ||
    /\s/.test(value)
  ) {
    throw new TypeError(error);
  }
  return value.replace(/\/+$/, '');
}

/**
 * Validate `gateway.standaloneWebSearch` and apply its default.
 * @param {boolean|null|undefined} value - Requested value
 * @param {boolean} hasRouter - Whether the gateway is a link-assistant/router origin
 * @returns {boolean} Whether the gateway serves Codex's standalone search route
 */
function normalizeStandaloneWebSearch(value, hasRouter) {
  if (value === undefined || value === null) {
    return hasRouter;
  }
  if (typeof value !== 'boolean') {
    throw new TypeError(
      'gateway.standaloneWebSearch (--gateway-standalone-web-search) must be a boolean'
    );
  }
  return value;
}

/**
 * Validate a gateway option and resolve the base URL for a tool.
 *
 * `{ baseUrl, tokenEnv }` sends the tool to `baseUrl` as is; `{ router,
 * tokenEnv }` appends the tool's link-assistant/router service path to the
 * router origin. `tokenEnv` names the variable holding the token: its value
 * is read by the tool and never appears on the command line.
 *
 * `standaloneWebSearch` says the gateway serves Codex's standalone search
 * route (`POST <base_url>/alpha/search`, issue #74). It defaults to `true`
 * for `router` (link-assistant/router serves it) and to `false` for
 * `baseUrl`.
 * @param {Object} gateway - Gateway option
 * @param {string} [tool] - Tool name, required to resolve `router`
 * @returns {{baseUrl: string|null, router: string|null, tokenEnv: string, standaloneWebSearch: boolean}} Normalized gateway; `baseUrl` is resolved when `tool` has a router path
 */
export function normalizeGateway(gateway, tool) {
  if (!gateway || typeof gateway !== 'object' || Array.isArray(gateway)) {
    throw new TypeError(
      'gateway must be an object: { baseUrl, tokenEnv } or { router, tokenEnv }'
    );
  }
  const { baseUrl, router, tokenEnv, standaloneWebSearch } = gateway;
  const hasBaseUrl = baseUrl !== undefined && baseUrl !== null;
  const hasRouter = router !== undefined && router !== null;
  if (hasBaseUrl === hasRouter) {
    throw new TypeError(
      'gateway needs exactly one of baseUrl (--gateway-base-url) or router (--gateway-router)'
    );
  }
  if (typeof tokenEnv !== 'string' || !GATEWAY_ENV_NAME.test(tokenEnv)) {
    throw new TypeError(
      'gateway.tokenEnv (--gateway-token-env) must name an environment variable ([A-Za-z_][A-Za-z0-9_]*)'
    );
  }
  const normalizedRouter = hasRouter
    ? normalizeGatewayUrl(router, 'gateway.router (--gateway-router)')
    : null;
  let resolved = hasBaseUrl
    ? normalizeGatewayUrl(baseUrl, 'gateway.baseUrl (--gateway-base-url)')
    : null;
  if (hasRouter && tool && ROUTER_SERVICE_PATHS[tool]) {
    resolved = `${normalizedRouter}${ROUTER_SERVICE_PATHS[tool]}`;
  }
  return {
    baseUrl: resolved,
    router: normalizedRouter,
    tokenEnv,
    standaloneWebSearch: normalizeStandaloneWebSearch(
      standaloneWebSearch,
      hasRouter
    ),
  };
}

/**
 * Resolve the gateway base URL for a tool, or throw when the tool has no
 * router path.
 * @param {Object} gateway - Gateway option
 * @param {string} tool - Tool name
 * @returns {{baseUrl: string, tokenEnv: string, standaloneWebSearch: boolean}} Base URL, token variable and standalone search support
 */
export function resolveGateway(gateway, tool) {
  const normalized = normalizeGateway(gateway, tool);
  if (!normalized.baseUrl) {
    throw new Error(
      `Tool "${tool}" has no link-assistant/router service path; pass gateway.baseUrl (--gateway-base-url) instead.`
    );
  }
  return {
    baseUrl: normalized.baseUrl,
    tokenEnv: normalized.tokenEnv,
    standaloneWebSearch: normalized.standaloneWebSearch,
  };
}

/**
 * Claude Code `--settings` value: `apiKeyHelper` prints the token from the
 * named variable, so only the variable name is on the command line.
 * @param {string} tokenEnv - Token variable name
 * @returns {string} Inline settings JSON
 */
export function claudeGatewaySettings(tokenEnv) {
  return JSON.stringify({ apiKeyHelper: `printenv ${tokenEnv}` });
}

/**
 * Codex `-c` overrides defining and selecting a custom provider whose
 * bearer token Codex reads from `env_key`.
 *
 * With `standaloneWebSearch`, the provider also declares
 * `supports_standalone_web_search = true` (issue #74). Codex sends no hosted
 * `web_search` tool to a Responses Lite model; it installs the standalone
 * `web.run` tool (`POST <base_url>/alpha/search`) instead, but only for the
 * built-in OpenAI provider or a provider with that flag (openai/codex
 * rust-v0.172.0 `core/src/tools/spec_plan.rs` and
 * `ext/web-search/src/extension.rs`). Without it a Lite model has no web
 * search tool at all.
 * @param {{baseUrl: string, tokenEnv: string, standaloneWebSearch?: boolean}} gateway - Resolved gateway
 * @returns {string[]} `-c` override values
 */
export function codexGatewayOverrides({
  baseUrl,
  tokenEnv,
  standaloneWebSearch = false,
}) {
  const prefix = `model_providers.${CODEX_GATEWAY_PROVIDER_ID}`;
  const overrides = [
    `model_provider=${toTomlValue(CODEX_GATEWAY_PROVIDER_ID)}`,
    `${prefix}.name=${toTomlValue('agent-commander gateway')}`,
    `${prefix}.base_url=${toTomlValue(baseUrl)}`,
    `${prefix}.env_key=${toTomlValue(tokenEnv)}`,
    `${prefix}.wire_api=${toTomlValue('responses')}`,
  ];
  if (standaloneWebSearch) {
    overrides.push(`${prefix}.supports_standalone_web_search=true`);
  }
  return overrides;
}

/**
 * Describe the tool's launch options and controller features.
 * @param {Object} toolConfig - Tool configuration
 * @returns {{reasoningEffort: boolean, reasoningEfforts: string[]|null, maxOutputTokens: boolean, temperature: boolean, mcpConfig: boolean, strictMcpConfig: boolean, additionalDirectories: boolean, attachments: boolean, jsonSchema: boolean, gateway: boolean, timeoutMs: boolean}}
 */
export function getLaunchCapabilities(toolConfig) {
  return {
    reasoningEffort: Boolean(toolConfig?.supportsReasoningEffort),
    reasoningEfforts: toolConfig?.reasoningEfforts || null,
    maxOutputTokens: Boolean(toolConfig?.supportsMaxOutputTokens),
    temperature: Boolean(toolConfig?.supportsTemperature),
    mcpConfig: Boolean(toolConfig?.supportsMcpConfig),
    strictMcpConfig: Boolean(toolConfig?.supportsStrictMcpConfig),
    additionalDirectories: Boolean(toolConfig?.supportsAdditionalDirectories),
    attachments: Boolean(toolConfig?.supportsAttachments),
    inputFiles: Boolean(toolConfig?.supportsInputFiles),
    webAccess: Boolean(toolConfig?.supportsWebAccess),
    jsonSchema: Boolean(toolConfig?.supportsJsonSchema),
    gateway: Boolean(toolConfig?.supportsGateway),
    timeoutMs: true,
  };
}

const LAUNCH_OPTIONS = [
  {
    key: 'maxOutputTokens',
    flag: 'supportsMaxOutputTokens',
    label: 'an output token budget (--max-output-tokens)',
  },
  {
    key: 'temperature',
    flag: 'supportsTemperature',
    label: 'sampling temperature (--temperature)',
  },
  {
    key: 'reasoningEffort',
    flag: 'supportsReasoningEffort',
    label: 'reasoning effort (--reasoning-effort)',
  },
  {
    key: 'mcpConfig',
    flag: 'supportsMcpConfig',
    label: 'MCP server configuration (--mcp-config)',
  },
  {
    key: 'strictMcpConfig',
    flag: 'supportsStrictMcpConfig',
    label: 'strict MCP configuration (--strict-mcp-config)',
  },
  {
    key: 'additionalDirectories',
    flag: 'supportsAdditionalDirectories',
    label: 'additional directories (--add-dir)',
    normalize: normalizeAdditionalDirectories,
  },
  {
    key: 'attachments',
    flag: 'supportsAttachments',
    label: 'file attachments (--attach)',
    normalize: normalizeAttachments,
  },
  {
    key: 'jsonSchema',
    flag: 'supportsJsonSchema',
    label: 'structured output (--json-schema)',
  },
  {
    key: 'gateway',
    flag: 'supportsGateway',
    label: 'an API gateway (--gateway-base-url / --gateway-router)',
  },
];

/**
 * List the tools that support a launch option.
 * @param {Object} tools - Tool configurations by name
 * @param {string} flag - Capability flag
 * @returns {string} Comma-separated tool names
 */
function supportingTools(tools, flag) {
  return Object.values(tools)
    .filter((tool) => tool[flag])
    .map((tool) => tool.name)
    .join(', ');
}

/**
 * Throw when a requested launch option has no native control in the tool.
 * @param {Object} options - Options
 * @param {string} options.tool - Tool name
 * @param {Object|undefined} options.toolConfig - Tool configuration
 * @param {Object} options.tools - All tool configurations
 * @param {Object} options.requested - Requested launch options
 * @param {string} [options.resume] - Session ID to resume
 */
export function assertLaunchOptionsSupported({
  tool,
  toolConfig,
  tools,
  requested,
  resume,
}) {
  validateMaxOutputTokens(requested.maxOutputTokens);
  validateTemperature(requested.temperature);
  validateWebAccess(tool, requested.webAccess, requested.extraArgs, resume);
  if (requested.webAccess !== undefined && !toolConfig?.supportsWebAccess) {
    throw new Error(
      `Tool "${tool}" does not support webAccess (--[no-]web-access).`
    );
  }
  if (
    requested.gateway !== undefined &&
    requested.gateway !== null &&
    requested.gateway !== false
  ) {
    normalizeGateway(requested.gateway, tool);
  }
  for (const { key, flag, label, normalize } of LAUNCH_OPTIONS) {
    const value = requested[key];
    const isRequested = normalize
      ? normalize(value).length > 0
      : value !== undefined && value !== null && value !== false;
    if (isRequested && !toolConfig?.[flag]) {
      throw new Error(
        `Tool "${tool}" does not support ${label}. Choose one of: ${supportingTools(tools, flag)}; or omit the option.`
      );
    }
  }
}

/**
 * Keep only the launch options a caller actually set, so they do not
 * override the same keys passed through `toolOptions` with `undefined`.
 * @param {Object} options - Launch options
 * @returns {Object} Options without undefined, null or false values
 */
export function definedLaunchOptions(options) {
  return Object.fromEntries(
    Object.entries(options).filter(
      ([, value]) => value !== undefined && value !== null && value !== false
    )
  );
}
