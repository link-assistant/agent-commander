import { ensurePolicy, probeHttp, problem } from './http-client.mjs';
import { openA2a } from './http-a2a.mjs';
import { openQwen, negotiated, qwenCapabilities } from './http-qwen.mjs';
import { openSession, modelRef } from './http-session.mjs';

const base = ['prompt', 'successive', 'resume'];
export const openCodeCapabilities = [
  ...base,
  'partial',
  'reply',
  'interrupt',
  'attachments',
];
export const v2Capabilities = [...openCodeCapabilities, 'queue', 'steer'];

async function probe(options) {
  const { tool, model, resume, connector } = options;
  const v2 = connector === 'http-v2';
  const canSetModel = tool !== 'gemini' && !(resume && (tool === 'qwen' || v2));
  ensurePolicy(options, { model: canSetModel });
  if (tool === 'opencode' || tool === 'agent') {
    modelRef(model, v2);
  }
  const report = await probeHttp(options);
  if (tool === 'qwen') {
    options.features = report.features;
    if (model && !report.features.includes('session_startup_config')) {
      throw problem(
        'Cannot confirm Qwen model without session_startup_config',
        'unsupported'
      );
    }
    report.capabilities = negotiated(report.features);
  }
  return report;
}

function route(tool, id, protocol, capabilities, open = openSession) {
  return {
    tools: [tool],
    id,
    protocol,
    transport: 'http',
    requiresEndpoint: true,
    input: 'json',
    output: tool === 'agent' ? 'json' : 'json+sse',
    ownership: 'shared',
    capabilities,
    probe,
    open,
  };
}

export const adapters = [
  route('opencode', 'http', 'opencode-v1', openCodeCapabilities),
  route('opencode', 'http-async', 'opencode-v1', openCodeCapabilities),
  route('opencode', 'http-v2', 'opencode-v2', v2Capabilities),
  route('agent', 'http', 'agent-session', [...base, 'attachments']),
  route('qwen', 'http', 'qwen-bridge', qwenCapabilities, openQwen),
  route(
    'gemini',
    'a2a',
    'a2a-0.3',
    [...base, 'partial', 'reply', 'interrupt'],
    openA2a
  ),
];
