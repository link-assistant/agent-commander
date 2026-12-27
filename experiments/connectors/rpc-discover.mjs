// Probe the locally installed ACP peers and Claude's MCP tool inventory.
// Do not forward account credentials or submit model messages.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectAgent } from '../../js/src/connectors/session.mjs';
import { probeConnector } from '../../js/src/connectors/registry.mjs';
import { openPeer } from '../../js/src/connectors/rpc-client.mjs';

const home = await mkdtemp(join(tmpdir(), 'ac-probe-'));
const env = {
  PATH: process.env.PATH,
  HOME: home,
  XDG_CONFIG_HOME: join(home, 'config'),
  CODEX_HOME: home,
  CLAUDE_CONFIG_DIR: home,
  OPENCODE_DISABLE_AUTOUPDATE: 'true',
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  NO_COLOR: '1',
};
const common = { workingDirectory: home, env, timeoutMs: 15000 };

async function checkAcp(tool) {
  const options = { ...common, connector: 'acp', tool };
  const probe = await probeConnector(options);
  if (!probe.available) {
    console.log(tool, probe.code, probe.message);
    return;
  }
  try {
    const client = await connectAgent(options);
    console.log(
      tool,
      probe.version,
      'ACP connected',
      client.info.capabilities.join(', ')
    );
    await client.close();
  } catch (error) {
    console.log(tool, probe.version, error.code, error.message.slice(0, 350));
  }
}

async function checkClaude() {
  const options = {
    ...common,
    executable: 'claude',
    signal: AbortSignal.timeout(15000),
  };
  const peer = await openPeer(options, ['mcp', 'serve'], () => {});
  try {
    const hello = await peer.submit('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'inventory', version: '1.0.0' },
    });
    await peer.write({ method: 'notifications/initialized' });
    const { result } = await peer.submit('tools/list', {});
    if (process.argv.includes('--mcp-only')) {
      for (const tool of result.tools.filter((t) =>
        ['Agent', 'SendMessage', 'ListAgents'].includes(t.name)
      )) {
        console.log(
          JSON.stringify(tool.inputSchema),
          tool.description.slice(0, 500)
        );
      }
    }
    console.log(
      'Claude MCP',
      hello.result.serverInfo,
      result.tools.map((tool) => tool.name).join(', ')
    );
  } finally {
    await peer.close();
  }
}

try {
  for (const tool of process.argv.includes('--mcp-only')
    ? []
    : ['gemini', 'qwen', 'opencode', 'agy', 'codex', 'claude']) {
    await checkAcp(tool);
  }
  await checkClaude();
} finally {
  await rm(home, { recursive: true, force: true });
}
