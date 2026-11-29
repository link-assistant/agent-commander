// Print the commands built for the gateway launch option (issue #65).
import { buildAgentCommand } from '../js/src/command-builder.mjs';

for (const [tool, gateway] of [
  ['claude', { router: 'https://router.example/', tokenEnv: 'ROUTER_TOKEN' }],
  ['codex', { router: 'https://router.example', tokenEnv: 'ROUTER_TOKEN' }],
  ['codex', { baseUrl: 'http://127.0.0.1:8080/v1', tokenEnv: 'GW_TOKEN' }],
]) {
  console.log(
    buildAgentCommand({
      tool,
      workingDirectory: '/tmp/work',
      prompt: 'Hello',
      gateway,
      isolation: 'docker',
      containerName: 'c1',
    })
  );
}
try {
  buildAgentCommand({
    tool: 'gemini',
    workingDirectory: '/tmp/work',
    gateway: { router: 'https://router.example', tokenEnv: 'T' },
  });
} catch (error) {
  console.log('gemini:', error.message);
}
