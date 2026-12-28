import { parseNotation } from './notation.mjs';
import { resolveGateway } from './tools/launch-options.mjs';

const providerId = 'agent_commander_gateway';
const configVariables = new Map([
  ['agent', 'LINK_ASSISTANT_AGENT_CONFIG_CONTENT'],
  ['opencode', 'OPENCODE_CONFIG_CONTENT'],
]);

export function compatibleGatewayConfigVariable(tool, gateway) {
  return gateway ? configVariables.get(tool) : undefined;
}

function configObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readConfig(env, variable) {
  try {
    const text = env[variable]?.trim() || '{}';
    const config = text.startsWith('(')
      ? parseNotation(text)
      : JSON.parse(text);
    if (!configObject(config) || !configObject(config.provider ?? {})) {
      throw new TypeError();
    }
    return config;
  } catch {
    throw new Error(
      `${variable} must contain a JSON configuration object or equivalent Links Notation`
    );
  }
}

export function compatibleGatewayModel(tool, gateway, model) {
  if (!compatibleGatewayConfigVariable(tool, gateway)) {
    return model;
  }
  const prefix = `${providerId}/`;
  const id =
    typeof model === 'string' && model.startsWith(prefix)
      ? model.slice(prefix.length)
      : model;
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error(`The API gateway for "${tool}" needs a model (--model).`);
  }
  return prefix + id;
}

/** Prepare the per-run model and update only the child's environment. */
export function prepareCompatibleGateway({ tool, gateway, model, env }) {
  const variable = compatibleGatewayConfigVariable(tool, gateway);
  if (!variable) {
    return model;
  }
  const config = readConfig(env, variable);
  const mapped = compatibleGatewayModel(tool, gateway, model ?? config.model);
  const id = mapped.slice(providerId.length + 1);
  const { baseUrl, tokenEnv } = resolveGateway(gateway, tool);
  const existing = config.provider?.[providerId];
  config.provider = {
    ...config.provider,
    [providerId]: {
      ...existing,
      npm: '@ai-sdk/openai-compatible',
      options: {
        ...existing?.options,
        baseURL: baseUrl,
        // Agent parses its inline config as plain JSON. OpenCode resolves its
        // inline config's environment references before parsing.
        apiKey: tool === 'agent' ? env[tokenEnv] : `{env:${tokenEnv}}`,
      },
      models: {
        ...existing?.models,
        [id]: existing?.models?.[id] ?? {},
      },
    },
  };
  if (
    Array.isArray(config.enabled_providers) &&
    !config.enabled_providers.includes(providerId)
  ) {
    config.enabled_providers.push(providerId);
  }
  if (Array.isArray(config.disabled_providers)) {
    config.disabled_providers = config.disabled_providers.filter(
      (provider) => provider !== providerId
    );
  }
  env[variable] = JSON.stringify(config);
  return mapped;
}
