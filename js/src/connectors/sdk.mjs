import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCodeCapabilities, v2Capabilities } from './http.mjs';
import { ensurePolicy, probeHttp, problem } from './http-client.mjs';
import { modelRef } from './http-session.mjs';
import { openQuery } from './sdk-query.mjs';
import { openPi, openCodex, openGemini } from './sdk-turns.mjs';
import { openOpenCode } from './sdk-opencode.mjs';

const stream = ['prompt', 'successive', 'resume', 'interrupt', 'partial'];
const query = [...stream, 'queue', 'reply'];

// Probe package metadata without running SDK initialization or scripts in
// the agent's (potentially untrusted) working directory.
async function resolvePackage(specifier) {
  let path;
  try {
    const entry = import.meta.resolve(specifier);
    path = dirname(fileURLToPath(entry));
    for (let depth = 0; depth < 5; depth++) {
      try {
        const manifest = JSON.parse(
          await readFile(join(path, 'package.json'), 'utf8')
        );
        if (manifest.name === specifier.split('/').slice(0, 2).join('/')) {
          return { entry, version: manifest.version };
        }
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw error;
        }
      }
      path = dirname(path);
    }
    throw new Error('Missing package metadata');
  } catch (error) {
    throw problem(
      `Install optional SDK ${specifier}: ${error.message}`,
      'dependency'
    );
  }
}

function policy(options) {
  const { tool, systemPrompt, connector } = options;
  const interactive = ['claude', 'qwen'].includes(tool);
  const v2 = connector === 'sdk-v2';
  ensurePolicy(options, {
    model: tool !== 'pi' && !(v2 && options.resume),
    planning: interactive || (tool === 'codex' && !options.planOnly),
    approvals: interactive,
  });
  if (systemPrompt && !interactive && tool !== 'gemini') {
    throw problem('SDK does not support systemPrompt', 'unsupported');
  }
  if (tool === 'opencode') {
    modelRef(options.model, v2);
  }
}

function sdk(
  tool,
  dependency,
  referenceVersion,
  capabilities,
  open,
  id = 'sdk'
) {
  const shared = tool === 'opencode' && id === 'sdk';
  return {
    id,
    tools: [tool],
    dependency,
    referenceVersion,
    capabilities,
    protocol: 'sdk',
    transport: 'sdk',
    ownership: shared ? 'shared' : 'owned',
    requiresEndpoint: shared,
    input: 'structured',
    output: 'events',
    async probe(options) {
      policy(options);
      const resolved = options.sdk
        ? { version: 'injected' }
        : await resolvePackage(dependency);
      options.sdkEntry = resolved.entry;
      const details = shared ? await probeHttp(options) : {};
      return {
        available: true,
        version: resolved.version,
        serverVersion: details.version,
      };
    },
    async open(options, emit, fail) {
      let module = options.sdk;
      if (!module) {
        try {
          module = await import(options.sdkEntry);
        } catch (error) {
          throw problem(
            `Cannot load ${dependency}: ${error.message}`,
            'dependency'
          );
        }
      }
      return open(options, emit, fail, module);
    },
  };
}

export const adapters = [
  sdk(
    'codex',
    '@openai/codex-sdk',
    '0.180.0',
    [...stream, 'attachments'],
    openCodex
  ),
  sdk('claude', '@anthropic-ai/claude-agent-sdk', '0.3.358', query, openQuery),
  sdk('qwen', '@qwen-code/sdk', '0.1.62', query, openQuery),
  sdk(
    'pi',
    '@earendil-works/pi-coding-agent',
    '1.12.0',
    [...stream, 'queue', 'steer'],
    openPi
  ),
  sdk(
    'gemini',
    '@google/gemini-cli-sdk',
    '0.76.0-nightly.20261215.ga637190d5',
    stream,
    openGemini
  ),
  sdk(
    'opencode',
    '@opencode-ai/sdk/v2',
    '1.19.6',
    openCodeCapabilities,
    openOpenCode
  ),
  sdk(
    'opencode',
    '@opencode/sdk',
    '2.6.7',
    v2Capabilities,
    openOpenCode,
    'sdk-v2'
  ),
];
