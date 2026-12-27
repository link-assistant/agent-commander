// Run with Node 22.18+ or a TypeScript runner after installing dependencies.
import { createConfigScope, type AgentOptions } from 'agent-commander/config';

const scope = createConfigScope({
  discoverConfig: false,
  configLino: 'defaults timeout-ms 2m\ndefaults json true',
});
for (const tool of [
  'codex',
  'claude',
  'opencode',
  'qwen',
  'gemini',
  'agent',
  'agy',
  'antigravity',
  'pi',
]) {
  const call: AgentOptions = {
    tool,
    workingDirectory: '.',
    configLino: 'defaults timeout-ms 1m',
    prompt: 'Explain this repository',
  };
  const { values, sources } = scope.inspectConfig(call);
  console.log(tool, values['timeout-ms'], sources['timeout-ms']);
  // To run this tool, use the same options with scope.agent(call).
}
