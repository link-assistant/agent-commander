// Show which Codex gateway runs declare standalone web search (issue #74).
// Codex 0.172 gives a Responses Lite model the web.run tool only when the
// provider sets supports_standalone_web_search = true.
import { getTool } from '../js/src/tools/index.mjs';

const codex = getTool({ toolName: 'codex' });
for (const gateway of [
  { router: 'https://router.example', tokenEnv: 'ROUTER_TOKEN' },
  {
    router: 'https://router.example',
    tokenEnv: 'ROUTER_TOKEN',
    standaloneWebSearch: false,
  },
  { baseUrl: 'https://gw.example/v1', tokenEnv: 'GW_TOKEN' },
  {
    baseUrl: 'https://gw.example/v1',
    tokenEnv: 'GW_TOKEN',
    standaloneWebSearch: true,
  },
]) {
  const args = codex.buildArgs({ prompt: 'hi', gateway });
  const search = args.some((arg) =>
    arg.endsWith('.supports_standalone_web_search=true')
  );
  console.log(JSON.stringify(gateway), '->', search ? 'web.run' : 'no flag');
}
